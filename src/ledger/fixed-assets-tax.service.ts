// F61: pajak khusus kategori aset tetap + laporan penyusutan fiskal
import type { Queryable } from "../db.js";
import { dec, fmt, LedgerError } from "../ledger.js";
import { ddmmyyyy, rupiah } from "./epph2126.service.js";

// PMK 96/PMK.03/2009 — kelompok harta berwujud & bangunan
export interface TaxAssetGroupDef {
  code: string;
  label: string;
  lifeMonths: number;
  method: "SL" | "DDB";
  slRate: number;
  ddbRate: number;
}

export const TAX_ASSET_GROUPS: TaxAssetGroupDef[] = [
  { code: "KELOMPOK_1", label: "Kelompok 1 (bukan bangunan)", lifeMonths: 48, method: "SL", slRate: 25, ddbRate: 50 },
  { code: "KELOMPOK_2", label: "Kelompok 2 (bukan bangunan)", lifeMonths: 96, method: "SL", slRate: 12.5, ddbRate: 25 },
  { code: "KELOMPOK_3", label: "Kelompok 3 (bukan bangunan)", lifeMonths: 192, method: "SL", slRate: 6.25, ddbRate: 12.5 },
  { code: "KELOMPOK_4", label: "Kelompok 4 (bukan bangunan)", lifeMonths: 240, method: "SL", slRate: 5, ddbRate: 10 },
  { code: "BANGUNAN_PERMANEN", label: "Bangunan Permanen", lifeMonths: 240, method: "SL", slRate: 5, ddbRate: 5 },
  { code: "BANGUNAN_TIDAK_PERMANEN", label: "Bangunan Tidak Permanen", lifeMonths: 120, method: "SL", slRate: 10, ddbRate: 10 },
];

export const FISCAL_DEPRECIATION_HEADER = [
  "No",
  "Aktiva",
  "Kategori",
  "Kelompok Pajak",
  "Metode Pajak",
  "Umur Fiskal (bln)",
  "Tarif Fiskal (%)",
  "Tanggal Perolehan",
  "Harga Perolehan",
  "Penyusutan Komersial",
  "Penyusutan Fiskal",
  "Selisih",
  "Akumulasi Komersial",
  "Akumulasi Fiskal",
  "Nilai Buku Fiskal",
];

// Peta label bebas (mis. "Kelompok 2", "Bangunan Permanen", "GROUP_3") ke kode baku.
export function normalizeTaxAssetGroup(raw: unknown): string | null {
  const g = String(raw ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (!g) return null;
  if (g.includes("bangunan")) return g.includes("tidak") ? "BANGUNAN_TIDAK_PERMANEN" : "BANGUNAN_PERMANEN";
  const m = g.match(/kelompok\s*([1-4])/) || g.match(/group\s*([1-4])/) || g.match(/^([1-4])$/);
  if (m) return `KELOMPOK_${m[1]}`;
  return null;
}

export function taxGroupDef(raw: unknown): TaxAssetGroupDef | null {
  const code = normalizeTaxAssetGroup(raw);
  return code ? TAX_ASSET_GROUPS.find((x) => x.code === code) ?? null : null;
}

function parseYear(v: unknown): number {
  const s = String(v ?? "").trim();
  if (!/^\d{4}$/.test(s)) throw new LedgerError("year must be YYYY", 400);
  const y = Number(s);
  if (y < 2000 || y > 2100) throw new LedgerError("year must be YYYY", 400);
  return y;
}

function yearMonth(date: string): { y: number; m: number } {
  return { y: Number(date.slice(0, 4)), m: Number(date.slice(5, 7)) };
}

// Jumlah bulan (inklusif bulan perolehan) s.d. bulan tanggal batas.
function monthsInclusive(acquisitionDate: string, upToDate: string): number {
  if (upToDate < acquisitionDate) return 0;
  const a = yearMonth(acquisitionDate);
  const u = yearMonth(upToDate);
  return Math.max(0, (u.y - a.y) * 12 + (u.m - a.m) + 1);
}

function fiscalMonthly(method: string, cost: bigint, life: number, monthsSoFar: number, accumulated: bigint): bigint {
  const remainingTotal = cost - accumulated;
  const remainingMonths = life - monthsSoFar;
  if (remainingMonths <= 0 || remainingTotal <= 0n) return 0n;
  if (remainingMonths === 1) return remainingTotal;
  if (method === "DDB") {
    const book = cost - accumulated;
    const raw = (book * 2n) / BigInt(life);
    return raw < remainingTotal ? raw : remainingTotal;
  }
  const monthly = cost / BigInt(life);
  return monthly < remainingTotal ? monthly : remainingTotal;
}

function fiscalAccumulated(method: string, cost: bigint, life: number, months: number): bigint {
  const n = Math.min(Math.max(months, 0), life);
  let acc = 0n;
  let sofar = 0;
  while (sofar < n) {
    const m = fiscalMonthly(method, cost, life, sofar, acc);
    if (m <= 0n) break;
    acc += m;
    sofar += 1;
  }
  return acc;
}

export interface TaxProfile {
  groupCode: string;
  groupLabel: string;
  method: "SL" | "DDB";
  lifeMonths: number;
  ratePercent: number;
}

function taxProfile(a: {
  tax_asset_group: string | null;
  tax_useful_life_months: number | null;
  tax_method: string | null;
  useful_life_months: number;
  method: string;
}): TaxProfile {
  const rawGroup = (a.tax_asset_group ?? "").trim();
  const def = taxGroupDef(rawGroup);
  const groupCode = def ? def.code : "";
  const groupLabel = def ? def.label : rawGroup || "Tanpa Kelompok Pajak";
  const method: "SL" | "DDB" = a.tax_method === "DDB" ? "DDB" : a.tax_method === "SL" ? "SL" : def ? def.method : "SL";
  const lifeMonths =
    a.tax_useful_life_months && a.tax_useful_life_months > 0
      ? a.tax_useful_life_months
      : def
        ? def.lifeMonths
        : a.useful_life_months;
  const slRate = def ? def.slRate : Math.round((100 / (lifeMonths / 12)) * 100) / 100;
  const ddbRate = def ? def.ddbRate : Math.round((200 / (lifeMonths / 12)) * 100) / 100;
  return {
    groupCode,
    groupLabel,
    method,
    lifeMonths,
    ratePercent: method === "DDB" ? ddbRate : slRate,
  };
}

export async function fiscalDepreciationReport(db: Queryable, companyId: string, yearInput: unknown) {
  const year = parseYear(yearInput);
  const yearStart = `${year}-01-01`;
  const yearEnd = `${year}-12-31`;
  const prevYearEnd = `${year - 1}-12-31`;

  const assets = await db.query<{
    id: string;
    number: string;
    name: string;
    acquisition_date: string;
    cost: string;
    salvage_value: string;
    useful_life_months: number;
    method: string;
    status: string;
    disposal_date: string | null;
    category_id: string | null;
    category_name: string | null;
    tax_asset_group: string | null;
    tax_useful_life_months: number | null;
    tax_method: string | null;
  }>(
    `SELECT fa.id, fa.number, fa.name,
            fa.acquisition_date::text AS acquisition_date,
            fa.cost, fa.salvage_value, fa.useful_life_months, fa.method, fa.status,
            fa.disposal_date::text AS disposal_date,
            fa.category_id, ac.name AS category_name,
            ac.tax_asset_group, ac.tax_useful_life_months, ac.tax_method
       FROM fixed_assets fa
       LEFT JOIN asset_categories ac ON ac.id = fa.category_id
      WHERE fa.company_id = $1 AND fa.status <> 'VOID' AND fa.acquisition_date <= $2::date
      ORDER BY fa.number`,
    [companyId, yearEnd],
  );

  const comm = await db.query<{ asset_id: string; opening: string; closing: string }>(
    `SELECT l.asset_id,
            SUM(CASE WHEN dr.date <= $3::date THEN l.amount ELSE 0 END) AS opening,
            SUM(CASE WHEN dr.date <= $2::date THEN l.amount ELSE 0 END) AS closing
       FROM depreciation_run_lines l
       JOIN depreciation_runs dr ON dr.id = l.run_id
      WHERE l.company_id = $1 AND dr.status = 'POSTED'
      GROUP BY l.asset_id`,
    [companyId, yearEnd, prevYearEnd],
  );
  const commByAsset = new Map(comm.rows.map((r) => [r.asset_id, r]));

  type Row = ReturnType<typeof buildRow>;
  const rows: Row[] = [];
  let tCost = 0n;
  let tCommOpen = 0n;
  let tCommDepr = 0n;
  let tCommClose = 0n;
  let tFisOpen = 0n;
  let tFisDepr = 0n;
  let tFisClose = 0n;

  function buildRow(a: (typeof assets.rows)[number]) {
    const acq = a.acquisition_date;
    const disposed = a.status === "DISPOSED" ? a.disposal_date : null;
    const profile = taxProfile(a);
    const cost = dec(a.cost);
    const salvage = dec(a.salvage_value);

    const c = commByAsset.get(a.id);
    const commOpen = c ? dec(c.opening) : 0n;
    const commClose = c ? dec(c.closing) : 0n;
    const commDepr = commClose - commOpen;

    const fiscalEndDate = disposed && disposed < yearEnd ? disposed : yearEnd;
    const monthsOpen = Math.min(monthsInclusive(acq, prevYearEnd), profile.lifeMonths);
    const monthsClose = Math.min(monthsInclusive(acq, fiscalEndDate), profile.lifeMonths);
    const fisOpen = fiscalAccumulated(profile.method, cost, profile.lifeMonths, monthsOpen);
    const fisClose = fiscalAccumulated(profile.method, cost, profile.lifeMonths, monthsClose);
    const fisDepr = fisClose - fisOpen;

    return {
      assetId: a.id,
      number: a.number,
      name: a.name,
      categoryName: a.category_name ?? "Tanpa Kategori",
      taxAssetGroup: profile.groupCode,
      taxAssetGroupLabel: profile.groupLabel,
      taxMethod: profile.method,
      taxLifeMonths: profile.lifeMonths,
      taxRatePercent: profile.ratePercent,
      acquisitionDate: acq,
      disposalDate: disposed,
      status: a.status,
      cost: fmt(cost),
      salvageValue: fmt(salvage),
      commercialOpening: fmt(commOpen),
      commercialDepreciation: fmt(commDepr),
      commercialClosing: fmt(commClose),
      fiscalOpening: fmt(fisOpen),
      fiscalDepreciation: fmt(fisDepr),
      fiscalClosing: fmt(fisClose),
      difference: fmt(commDepr - fisDepr),
      commercialBookValue: fmt(cost - commClose),
      fiscalBookValue: fmt(cost - fisClose),
      _cost: cost,
      _commOpen: commOpen,
      _commDepr: commDepr,
      _commClose: commClose,
      _fisOpen: fisOpen,
      _fisDepr: fisDepr,
      _fisClose: fisClose,
    };
  }

  for (const a of assets.rows) {
    if (a.status === "DISPOSED" && a.disposal_date && a.disposal_date < yearStart) continue;
    const r = buildRow(a);
    tCost += r._cost;
    tCommOpen += r._commOpen;
    tCommDepr += r._commDepr;
    tCommClose += r._commClose;
    tFisOpen += r._fisOpen;
    tFisDepr += r._fisDepr;
    tFisClose += r._fisClose;
    rows.push(r);
  }

  const clean = rows.map(({ _cost, _commOpen, _commDepr, _commClose, _fisOpen, _fisDepr, _fisClose, ...rest }) => rest);

  const groupMap = new Map<string, { group: string; label: string; assetCount: number; cost: bigint; fiscalDepreciation: bigint; fiscalClosing: bigint }>();
  for (const r of rows) {
    const key = r.taxAssetGroup || "";
    const prev = groupMap.get(key) ?? {
      group: r.taxAssetGroup,
      label: r.taxAssetGroupLabel,
      assetCount: 0,
      cost: 0n,
      fiscalDepreciation: 0n,
      fiscalClosing: 0n,
    };
    prev.assetCount += 1;
    prev.cost += r._cost;
    prev.fiscalDepreciation += r._fisDepr;
    prev.fiscalClosing += r._fisClose;
    groupMap.set(key, prev);
  }
  const byGroup = [...groupMap.values()]
    .map((g) => ({
      group: g.group,
      label: g.label,
      assetCount: g.assetCount,
      cost: fmt(g.cost),
      fiscalDepreciation: fmt(g.fiscalDepreciation),
      fiscalClosing: fmt(g.fiscalClosing),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));

  return {
    year,
    startDate: yearStart,
    endDate: yearEnd,
    rows: clean,
    totals: {
      assetCount: rows.length,
      cost: fmt(tCost),
      commercialOpening: fmt(tCommOpen),
      commercialDepreciation: fmt(tCommDepr),
      commercialClosing: fmt(tCommClose),
      fiscalOpening: fmt(tFisOpen),
      fiscalDepreciation: fmt(tFisDepr),
      fiscalClosing: fmt(tFisClose),
      difference: fmt(tCommDepr - tFisDepr),
      commercialBookValue: fmt(tCost - tCommClose),
      fiscalBookValue: fmt(tCost - tFisClose),
    },
    byGroup,
  };
}

export async function fiscalDepreciationReportCsv(db: Queryable, companyId: string, yearInput: unknown) {
  const rep = await fiscalDepreciationReport(db, companyId, yearInput);
  const rows: string[][] = rep.rows.map((x) => [
    x.number,
    x.name,
    x.categoryName,
    x.taxAssetGroupLabel,
    x.taxMethod,
    String(x.taxLifeMonths),
    String(x.taxRatePercent),
    ddmmyyyy(x.acquisitionDate),
    rupiah(x.cost),
    rupiah(x.commercialDepreciation),
    rupiah(x.fiscalDepreciation),
    rupiah(x.difference),
    rupiah(x.commercialClosing),
    rupiah(x.fiscalClosing),
    rupiah(x.fiscalBookValue),
  ]);
  rows.push([
    "",
    "Jumlah",
    "",
    "",
    "",
    "",
    "",
    "",
    rupiah(rep.totals.cost),
    rupiah(rep.totals.commercialDepreciation),
    rupiah(rep.totals.fiscalDepreciation),
    rupiah(rep.totals.difference),
    rupiah(rep.totals.commercialClosing),
    rupiah(rep.totals.fiscalClosing),
    rupiah(rep.totals.fiscalBookValue),
  ]);
  return {
    filename: `fiscal-depreciation-${rep.year}.csv`,
    header: FISCAL_DEPRECIATION_HEADER,
    rows,
  };
}
