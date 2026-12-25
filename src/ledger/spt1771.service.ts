import type { Queryable } from "../db.js";
import { dec, fmt, LedgerError } from "../ledger.js";

const SCALE = 10000n;
// Pembulatan PKP ke bawah per seribu rupiah.
const PKP_UNIT = 1000n * SCALE;
// Batas peredaran bruto fasilitas Pasal 31E (4,8 miliar) dan batas 50 miliar.
const FACILITY_CEILING = BigInt("4800000000") * SCALE;
const GROSS_LIMIT = BigInt("50000000000") * SCALE;

export interface Spt1771Params {
  year?: string;
  fiscalCorrectionPositive?: string | number;
  fiscalCorrectionNegative?: string | number;
  compensationLoss?: string | number;
  pph25Paid?: string | number;
  facility?: string | boolean;
}

function nonNeg(value: string | number | undefined, name: string): bigint {
  if (value === undefined || value === null || value === "") return 0n;
  const n = dec(value);
  if (n < 0n) throw new LedgerError(`${name} must not be negative`, 400);
  return n;
}

function requireYear(raw: string | undefined): string {
  if (!raw || !/^\d{4}$/.test(raw)) throw new LedgerError("year must be YYYY", 400);
  return raw;
}

async function sumPayrollPph21(db: Queryable, companyId: string, year: string): Promise<bigint> {
  const r = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM(pph21),0) AS total FROM payrolls
      WHERE company_id = $1 AND period LIKE $2 AND COALESCE(status,'POSTED') <> 'VOID'`,
    [companyId, `${year}-%`],
  );
  return dec(r.rows[0]?.total ?? "0");
}

async function sumPph23Received(db: Queryable, companyId: string, from: string, to: string): Promise<bigint> {
  const r = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM(amount),0) AS total FROM pph23_withholdings
      WHERE company_id = $1 AND type = 'RECEIVED' AND status = 'POSTED' AND date >= $2 AND date <= $3`,
    [companyId, from, to],
  );
  return dec(r.rows[0]?.total ?? "0");
}

async function sumPphFinalReceived(
  db: Queryable,
  companyId: string,
  from: string,
  to: string,
  kinds: string[],
): Promise<bigint> {
  const r = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM(amount),0) AS total FROM pph_final_withholdings
      WHERE company_id = $1 AND type = 'RECEIVED' AND status = 'POSTED'
        AND date >= $2 AND date <= $3 AND tax_kind = ANY($4::text[])`,
    [companyId, from, to, kinds],
  );
  return dec(r.rows[0]?.total ?? "0");
}

export async function spt1771Return(db: Queryable, companyId: string, params: Spt1771Params = {}) {
  const year = requireYear(params.year);
  const from = `${year}-01-01`;
  const to = `${year}-12-31`;

  const positive = nonNeg(params.fiscalCorrectionPositive, "fiscalCorrectionPositive");
  const negative = nonNeg(params.fiscalCorrectionNegative, "fiscalCorrectionNegative");
  const compensationLoss = nonNeg(params.compensationLoss, "compensationLoss");
  const pph25Paid = nonNeg(params.pph25Paid, "pph25Paid");
  const facilityFlag =
    params.facility === undefined || params.facility === null || params.facility === ""
      ? true
      : !(params.facility === false || params.facility === "false" || params.facility === "0");

  const pl = await db.query<{ type: string; d: string; c: string }>(
    `SELECT a.type, COALESCE(SUM(jl.debit),0) AS d, COALESCE(SUM(jl.credit),0) AS c
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
       JOIN accounts a ON a.id = jl.account_id
      WHERE jl.company_id = $1 AND j.date >= $2 AND j.date <= $3
        AND a.type IN ('REVENUE','EXPENSE') AND j.source <> 'CLOSE'
      GROUP BY a.type`,
    [companyId, from, to],
  );
  let revenue = 0n;
  let expense = 0n;
  for (const r of pl.rows) {
    if (r.type === "REVENUE") revenue += dec(r.c) - dec(r.d);
    else expense += dec(r.d) - dec(r.c);
  }

  const commercialProfit = revenue - expense;
  const netoFiskal = commercialProfit + positive - negative;
  const afterLoss = netoFiskal - compensationLoss;
  const pkp = afterLoss > 0n ? (afterLoss / PKP_UNIT) * PKP_UNIT : 0n;

  const facilityApplied = facilityFlag && revenue > 0n && revenue <= GROSS_LIMIT && pkp > 0n;
  let taxPayable = 0n;
  let facilityPkp = 0n;
  if (pkp > 0n) {
    if (facilityApplied) {
      facilityPkp = (FACILITY_CEILING * pkp) / revenue;
      if (facilityPkp > pkp) facilityPkp = pkp;
      taxPayable = (facilityPkp * 11n) / 100n + ((pkp - facilityPkp) * 22n) / 100n;
    } else {
      taxPayable = (pkp * 22n) / 100n;
    }
  }

  const pph21 = await sumPayrollPph21(db, companyId, year);
  const pph23 = await sumPph23Received(db, companyId, from, to);
  const pph22 = await sumPphFinalReceived(db, companyId, from, to, ["PPH_22"]);
  const pph15 = await sumPphFinalReceived(db, companyId, from, to, ["PPH_15"]);
  const pph24 = await sumPphFinalReceived(db, companyId, from, to, ["PPH_24"]);
  const pphFinalReceived = await sumPphFinalReceived(db, companyId, from, to, ["PPH_FINAL", "PPH_4_2"]);
  const totalCredits = pph21 + pph23 + pph22 + pph15 + pph24 + pph25Paid;

  const balance = taxPayable - totalCredits;
  const pph29 = balance > 0n ? balance : 0n;
  const pph28a = balance < 0n ? -balance : 0n;

  return {
    year,
    from,
    to,
    revenue: fmt(revenue),
    expense: fmt(expense),
    commercialProfit: fmt(commercialProfit),
    fiscalCorrectionPositive: fmt(positive),
    fiscalCorrectionNegative: fmt(negative),
    netoFiskal: fmt(netoFiskal),
    compensationLoss: fmt(compensationLoss),
    pkp: fmt(pkp),
    rate: 22,
    facilityApplied,
    facilityPkp: fmt(facilityPkp),
    taxPayable: fmt(taxPayable),
    credits: {
      pph21: fmt(pph21),
      pph23: fmt(pph23),
      pph22: fmt(pph22),
      pph15: fmt(pph15),
      pph24: fmt(pph24),
      pph25: fmt(pph25Paid),
      total: fmt(totalCredits),
    },
    pphFinalReceived: fmt(pphFinalReceived),
    pph29: fmt(pph29),
    pph28a: fmt(pph28a),
    status: pph29 > 0n ? "KURANG_BAYAR" : pph28a > 0n ? "LEBIH_BAYAR" : "NIHIL",
  };
}

export async function spt1771ReturnCsv(db: Queryable, companyId: string, params: Spt1771Params = {}) {
  const r = await spt1771Return(db, companyId, params);
  const rows: string[][] = [
    ["Peredaran bruto (pendapatan)", r.revenue],
    ["Beban usaha", r.expense],
    ["Laba komersial", r.commercialProfit],
    ["Koreksi fiskal positif", r.fiscalCorrectionPositive],
    ["Koreksi fiskal negatif", r.fiscalCorrectionNegative],
    ["Penghasilan neto fiskal", r.netoFiskal],
    ["Kompensasi kerugian tahun lalu", r.compensationLoss],
    ["Penghasilan Kena Pajak (dibulatkan ribuan)", r.pkp],
    ["Tarif PPh Badan (%)", String(r.rate)],
    ["Fasilitas Pasal 31E", r.facilityApplied ? "YA" : "TIDAK"],
    ["PKP fasilitas 31E", r.facilityPkp],
    ["PPh terutang", r.taxPayable],
    ["Kredit PPh 21", r.credits.pph21],
    ["Kredit PPh 23", r.credits.pph23],
    ["Kredit PPh 22", r.credits.pph22],
    ["Kredit PPh 15", r.credits.pph15],
    ["Kredit PPh 24", r.credits.pph24],
    ["Kredit PPh 25", r.credits.pph25],
    ["Total kredit pajak", r.credits.total],
    ["PPh 29 kurang bayar", r.pph29],
    ["PPh 28A lebih bayar", r.pph28a],
    ["Status", r.status],
  ];
  return { filename: `spt-1771-${r.year}.csv`, header: ["Uraian", "Jumlah"], rows, data: r };
}
