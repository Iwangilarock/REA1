// F52: SPT Masa PPh Unifikasi + ekspor e-Bupot Unifikasi (format sheet 42152223 DJP)
import type { Queryable } from "../db.js";
import { dec, fmt, LedgerError } from "../ledger.js";

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const OBJECT_CODE_RE = /^\d{2}-\d{3}-\d{2}$/;

// Header e-Bupot Unifikasi sheet 42152223 (20 kolom, urutan DJP).
export const EBUPOT_UNIFIKASI_HEADER = [
  "No",
  "Tgl Pemotongan (dd/MM/yyyy)",
  "Penerima Penghasilan? (NPWP/NIK)",
  "NPWP (tanpa format/tanda baca)",
  "NIK (tanpa format/tanda baca)",
  "Nama Penerima Penghasilan Sesuai NIK",
  "Nama Penerima qq (khusus NPWP Keluarga)",
  "Nomor Telp",
  "Kode Objek Pajak",
  "Tempat Lahir Penerima",
  "Tanggal Lahir Penerima (dd/MM/yyyy)",
  "Alamat Penerima",
  "No Paspor Penerima",
  "No Kitas Penerima",
  "Penandatangan Menggunakan? (NPWP/NIK)",
  "NPWP Penandatangan (tanpa format/tanda baca)",
  "NIK Penandatangan (tanpa format/tanda baca)",
  "Nama Penandatangan",
  "Penghasilan Bruto",
  "Mendapatkan Fasilitas? (N/SKD/DTP)",
];

const FINAL_LABELS: Record<string, string> = {
  PPH_FINAL: "PPh Final",
  PPH_4_2: "PPh Pasal 4 ayat (2)",
  PPH_15: "PPh Pasal 15",
  PPH_22: "PPh Pasal 22",
  PPH_24: "PPh Pasal 24",
};

function validMonth(month?: string): string {
  const m = month && month !== "" ? month : new Date().toISOString().slice(0, 7);
  if (!MONTH_RE.test(m)) throw new LedgerError("month must be YYYY-MM", 400);
  return m;
}

function digits(v: unknown): string {
  return String(v ?? "").replace(/\D/g, "");
}

function isoDate(v: unknown): string {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v ?? "").slice(0, 10);
}

function ddmmyyyy(date: string): string {
  const [y, m, d] = date.split("-");
  return `${d}/${m}/${y}`;
}

function objectCode(taxObject: string): string {
  const code = taxObject.trim();
  return OBJECT_CODE_RE.test(code) ? code : "";
}

interface Acc {
  count: number;
  base: bigint;
  amount: bigint;
}

function acc(): Acc {
  return { count: 0, base: 0n, amount: 0n };
}

function add(a: Acc, b: Acc): void {
  a.count += b.count;
  a.base += b.base;
  a.amount += b.amount;
}

function out(a: Acc) {
  return { count: a.count, baseAmount: fmt(a.base), amount: fmt(a.amount) };
}

export async function pphUnifikasiReturn(db: Queryable, companyId: string, month?: string) {
  const m = validMonth(month);

  const p21 = await db.query<{ count: number; gross: string; pph21: string }>(
    `SELECT count(*)::int AS count, COALESCE(SUM(gross),0) AS gross, COALESCE(SUM(pph21),0) AS pph21
       FROM payrolls
      WHERE company_id = $1 AND period = $2 AND status <> 'VOID'`,
    [companyId, m],
  );
  const a21: Acc = {
    count: p21.rows[0]?.count ?? 0,
    base: dec(p21.rows[0]?.gross ?? "0"),
    amount: dec(p21.rows[0]?.pph21 ?? "0"),
  };

  const p23 = await db.query<{ type: string; count: number; base_amount: string; amount: string }>(
    `SELECT type, count(*)::int AS count,
            COALESCE(SUM(base_amount),0) AS base_amount,
            COALESCE(SUM(amount),0) AS amount
       FROM pph23_withholdings
      WHERE company_id = $1 AND status = 'POSTED' AND to_char(date,'YYYY-MM') = $2
      GROUP BY type`,
    [companyId, m],
  );
  const a23w = acc();
  const a23r = acc();
  for (const r of p23.rows) {
    const t = { count: r.count, base: dec(r.base_amount), amount: dec(r.amount) };
    add(r.type === "WITHHELD" ? a23w : a23r, t);
  }

  const pf = await db.query<{
    tax_kind: string;
    type: string;
    count: number;
    base_amount: string;
    amount: string;
  }>(
    `SELECT tax_kind, type, count(*)::int AS count,
            COALESCE(SUM(base_amount),0) AS base_amount,
            COALESCE(SUM(amount),0) AS amount
       FROM pph_final_withholdings
      WHERE company_id = $1 AND status = 'POSTED' AND to_char(date,'YYYY-MM') = $2
      GROUP BY tax_kind, type
      ORDER BY tax_kind, type`,
    [companyId, m],
  );
  const afw = acc();
  const afr = acc();
  const byKindW = new Map<string, Acc>();
  const byKindR = new Map<string, Acc>();
  for (const r of pf.rows) {
    const t = { count: r.count, base: dec(r.base_amount), amount: dec(r.amount) };
    const map = r.type === "WITHHELD" ? byKindW : byKindR;
    add(r.type === "WITHHELD" ? afw : afr, t);
    const entry = map.get(r.tax_kind) ?? acc();
    add(entry, t);
    map.set(r.tax_kind, entry);
  }
  const kindRows = (map: Map<string, Acc>) =>
    Array.from(map.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([kind, a]) => ({ taxKind: kind, label: FINAL_LABELS[kind] ?? kind, ...out(a) }));
  const finalRows = kindRows(byKindW);
  const finalRowsR = kindRows(byKindR);

  const totalWithheld = acc();
  add(totalWithheld, a21);
  add(totalWithheld, a23w);
  add(totalWithheld, afw);
  const totalReceived = acc();
  add(totalReceived, a23r);
  add(totalReceived, afr);
  const total = acc();
  add(total, totalWithheld);
  add(total, totalReceived);

  return {
    form: "SPT MASA PPh UNIFIKASI",
    month: m,
    pph21: out(a21),
    pph23: { withheld: out(a23w), received: out(a23r) },
    pphFinal: {
      withheld: { ...out(afw), byKind: finalRows },
      received: { ...out(afr), byKind: finalRowsR },
    },
    total: {
      ...out(total),
      withheld: out(totalWithheld),
      received: out(totalReceived),
    },
  };
}

export async function pphUnifikasiReturnCsv(db: Queryable, companyId: string, month?: string) {
  const r = await pphUnifikasiReturn(db, companyId, month);
  const rows: (string | number)[][] = [
    [r.month, "PPh 21", "WITHHELD", r.pph21.count, r.pph21.baseAmount, r.pph21.amount],
    [r.month, "PPh 23", "WITHHELD", r.pph23.withheld.count, r.pph23.withheld.baseAmount, r.pph23.withheld.amount],
    [r.month, "PPh 23", "RECEIVED", r.pph23.received.count, r.pph23.received.baseAmount, r.pph23.received.amount],
  ];
  for (const k of r.pphFinal.withheld.byKind) {
    rows.push([r.month, k.label, "WITHHELD", k.count, k.baseAmount, k.amount]);
  }
  rows.push([r.month, "PPh Final", "RECEIVED", r.pphFinal.received.count, r.pphFinal.received.baseAmount, r.pphFinal.received.amount]);
  rows.push([r.month, "TOTAL", "WITHHELD", r.total.withheld.count, r.total.withheld.baseAmount, r.total.withheld.amount]);
  rows.push([r.month, "TOTAL", "RECEIVED", r.total.received.count, r.total.received.baseAmount, r.total.received.amount]);
  rows.push([r.month, "TOTAL", "ALL", r.total.count, r.total.baseAmount, r.total.amount]);
  return {
    filename: `pph-unifikasi-${r.month}.csv`,
    header: ["Bulan", "Jenis Pajak", "Jenis", "Jumlah", "Dasar", "PPh"],
    rows,
  };
}

export async function pphUnifikasiBupot(db: Queryable, companyId: string, month?: string) {
  const m = validMonth(month);
  const company = await db.query<{ name: string; npwp: string }>(
    `SELECT COALESCE(c.name, '') AS name, COALESCE(cs.npwp, '') AS npwp
       FROM companies c
       LEFT JOIN company_settings cs ON cs.company_id = c.id
      WHERE c.id = $1`,
    [companyId],
  );
  const q = await db.query<{
    source: string;
    number: string;
    date: Date | string;
    counterpart_name: string;
    npwp: string;
    address: string;
    phone: string;
    tax_object: string;
    base_amount: string;
    rate: string;
    amount: string;
  }>(
    `SELECT 'PPH23' AS source, w.number, w.date, w.counterpart_name,
            COALESCE(c.npwp, '') AS npwp, COALESCE(c.address, '') AS address, COALESCE(c.phone, '') AS phone,
            w.tax_object, w.base_amount, w.rate, w.amount
       FROM pph23_withholdings w
       LEFT JOIN contacts c ON c.id = w.contact_id
      WHERE w.company_id = $1 AND w.type = 'WITHHELD' AND w.status = 'POSTED'
        AND to_char(w.date,'YYYY-MM') = $2
     UNION ALL
     SELECT w.tax_kind AS source, w.number, w.date, w.counterpart_name,
            COALESCE(c.npwp, '') AS npwp, COALESCE(c.address, '') AS address, COALESCE(c.phone, '') AS phone,
            w.tax_object, w.base_amount, w.rate, w.amount
       FROM pph_final_withholdings w
       LEFT JOIN contacts c ON c.id = w.contact_id
      WHERE w.company_id = $1 AND w.type = 'WITHHELD' AND w.status = 'POSTED'
        AND to_char(w.date,'YYYY-MM') = $2
      ORDER BY date, number`,
    [companyId, m],
  );
  let base = 0n;
  let amount = 0n;
  const rows = q.rows.map((r) => {
    const b = dec(r.base_amount);
    const a = dec(r.amount);
    base += b;
    amount += a;
    return {
      source: r.source,
      number: r.number,
      date: isoDate(r.date),
      counterpartName: r.counterpart_name,
      npwp: r.npwp,
      address: r.address,
      phone: r.phone,
      taxObject: r.tax_object,
      objectCode: objectCode(r.tax_object),
      baseAmount: fmt(b),
      rate: fmt(dec(r.rate)),
      amount: fmt(a),
    };
  });
  return {
    month: m,
    company: { name: company.rows[0]?.name ?? "", npwp: company.rows[0]?.npwp ?? "" },
    rows,
    total: { count: rows.length, baseAmount: fmt(base), amount: fmt(amount) },
  };
}

export async function pphUnifikasiBupotCsv(db: Queryable, companyId: string, month?: string) {
  const rep = await pphUnifikasiBupot(db, companyId, month);
  const signerNpwp = digits(rep.company.npwp);
  return {
    filename: `e-bupot-unifikasi-${rep.month}.csv`,
    header: EBUPOT_UNIFIKASI_HEADER,
    rows: rep.rows.map((row, i) => {
      const npwp = digits(row.npwp);
      return [
        String(i + 1),
        ddmmyyyy(row.date),
        npwp ? "NPWP" : "NIK",
        npwp,
        "",
        row.counterpartName,
        "",
        row.phone,
        row.objectCode,
        "",
        "",
        row.address,
        "",
        "",
        signerNpwp ? "NPWP" : "NIK",
        signerNpwp,
        "",
        rep.company.name,
        row.baseAmount,
        "N",
      ];
    }),
  };
}
