import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber, postJournal } from "../ledger.js";
import {
  deleteMovementsByRef,
  divAmount,
  getItemRow,
  getStockState,
  getWarehouseRow,
  insertItemMovement,
  mulAmount,
} from "./inventory.service.js";
import { getModulePreferenceValues } from "./module-preferences.service.js";

function positive(v: unknown, label: string): bigint {
  if (v === undefined || v === null || v === "") throw new LedgerError(`${label} required`, 400);
  const n = dec(v as string | number);
  if (n <= 0n) throw new LedgerError(`${label} must be greater than 0`, 400);
  return n;
}

function nonNegative(v: unknown, label: string): bigint {
  if (v === undefined || v === null || v === "") throw new LedgerError(`${label} required`, 400);
  const n = dec(v as string | number);
  if (n < 0n) throw new LedgerError(`${label} must be non-negative`, 400);
  return n;
}

function validDate(v: unknown, label: string): string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    throw new LedgerError(`${label} must be a valid date (YYYY-MM-DD)`, 400);
  }
  const [y, m, d] = v.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new LedgerError(`${label} must be a valid date (YYYY-MM-DD)`, 400);
  }
  return v;
}

function positiveInt(v: unknown, label: string): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) {
    throw new LedgerError(`${label} must be a positive integer`, 400);
  }
  return v;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

async function accountIdByCode(db: Queryable, companyId: string, code: string): Promise<string> {
  const r = await db.query<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = $2`,
    [companyId, code],
  );
  if (!r.rows.length) throw new LedgerError(`Account code not found: ${code}`, 404);
  return r.rows[0].id;
}

async function accountById(db: Queryable, companyId: string, id: string): Promise<string> {
  const r = await db.query<{ id: string }>(
    `SELECT id FROM accounts WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Account not found", 404);
  return r.rows[0].id;
}

async function resolveAccount(
  db: Queryable,
  companyId: string,
  id: string | undefined | null,
  defaultCode: string,
): Promise<string> {
  if (id) return accountById(db, companyId, id);
  return accountIdByCode(db, companyId, defaultCode);
}

async function reverseJournal(
  db: Queryable,
  companyId: string,
  journalId: string,
  opts: { userId?: string | null; memo?: string; date?: string },
) {
  const lines = await db.query<{ account_id: string; debit: string; credit: string }>(
    `SELECT account_id, debit, credit FROM journal_lines WHERE journal_id = $1 AND company_id = $2`,
    [journalId, companyId],
  );
  if (!lines.rows.length) throw new LedgerError("Journal not found", 404);
  return postJournal(db, {
    companyId,
    date: opts.date ?? today(),
    memo: opts.memo ?? "Reversal",
    source: "JV",
    userId: opts.userId ?? null,
    lines: lines.rows.map((l) => ({ accountId: l.account_id, debit: l.credit, credit: l.debit })),
  });
}

function yearMonth(date: string): { y: number; m: number } {
  const [y, m] = date.split("-").map(Number);
  return { y, m };
}

function monthEnd(date: string): string {
  const { y, m } = yearMonth(date);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${y}-${String(m).padStart(2, "0")}-${String(last).padStart(2, "0")}`;
}

async function accumulatedFor(db: Queryable, companyId: string, assetId: string): Promise<bigint> {
  const r = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM(l.amount),0) AS total
       FROM depreciation_run_lines l
       JOIN depreciation_runs r ON r.id = l.run_id
      WHERE l.company_id = $1 AND l.asset_id = $2 AND r.status = 'POSTED'`,
    [companyId, assetId],
  );
  return dec(r.rows[0]?.total ?? "0");
}

function floorDiv(a: bigint, b: bigint): bigint {
  return a / b;
}

function monthlyDepreciation(
  method: string,
  cost: bigint,
  salvage: bigint,
  life: number,
  monthsSoFar: number,
  accumulated: bigint,
): bigint {
  const base = cost - salvage;
  const remainingTotal = base - accumulated;
  const remainingMonths = life - monthsSoFar;
  if (remainingMonths <= 0 || remainingTotal <= 0n) return 0n;

  if (method === "SL") {
    if (remainingMonths === 1) return remainingTotal;
    const monthly = base / BigInt(life);
    return monthly < remainingTotal ? monthly : remainingTotal;
  }
  if (method === "DDB") {
    const book = cost - accumulated;
    const raw = (book * 2n) / BigInt(life);
    return raw < remainingTotal ? raw : remainingTotal;
  }
  const totalWeight = (BigInt(life) * BigInt(life + 1)) / 2n;
  const raw = (base * BigInt(remainingMonths)) / totalWeight;
  return raw < remainingTotal ? raw : remainingTotal;
}

// ------------------------------------------------------------------ Assets

export async function createFixedAsset(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    name?: string;
    acquisitionDate?: string;
    cost?: string | number;
    salvageValue?: string | number;
    usefulLifeMonths?: number;
    method?: string;
    assetAccountId?: string;
    accumAccountId?: string;
    deprAccountId?: string;
    creditAccountId?: string;
    location?: string;
    memo?: string;
    categoryId?: string;
  },
) {
  if (!body?.name || !String(body.name).trim()) throw new LedgerError("name required", 400);
  const acquisitionDate = validDate(body.acquisitionDate, "acquisitionDate");
  const cost = positive(body.cost, "cost");
  const salvage = body.salvageValue === undefined || body.salvageValue === null || body.salvageValue === ""
    ? 0n
    : nonNegative(body.salvageValue, "salvageValue");
  if (salvage >= cost) throw new LedgerError("salvageValue must be less than cost", 400);
  const category = body.categoryId ? await getAssetCategoryRow(db, ctx.companyId, body.categoryId) : null;
  const pref = await getModulePreferenceValues(db, ctx.companyId, "fixed-assets");
  const usefulLifeMonths = body.usefulLifeMonths === undefined || body.usefulLifeMonths === null
    ? (category ? category.useful_life_months : positiveInt(Number(pref.defaultLifeMonths), "usefulLifeMonths"))
    : positiveInt(body.usefulLifeMonths, "usefulLifeMonths");
  const method = body.method ?? category?.method ?? String(pref.defaultMethod);
  if (method !== "SL" && method !== "DDB" && method !== "SYD") {
    throw new LedgerError("method must be SL, DDB or SYD", 400);
  }
  const intangible = category?.asset_type === "INTANGIBLE";
  const assetAccountId = await resolveAccount(db, ctx.companyId, body.assetAccountId ?? category?.asset_account_id, intangible ? "1520" : String(pref.assetAccount || "1500"));
  const accumAccountId = await resolveAccount(db, ctx.companyId, body.accumAccountId ?? category?.accum_account_id, intangible ? "1530" : String(pref.accumAccount || "1510"));
  const deprAccountId = await resolveAccount(db, ctx.companyId, body.deprAccountId ?? category?.depr_account_id, intangible ? "6320" : String(pref.depreciationAccount || "6300"));
  const creditAccountId = await resolveAccount(db, ctx.companyId, body.creditAccountId, String(pref.creditAccount || "1110"));

  const location = typeof body.location === "string" ? body.location.trim() : "";
  const number = await nextNumber(db, ctx.companyId, "FA", "fixed_assets", undefined, ctx.userId);
  const id = randomUUID();
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date: acquisitionDate,
    memo: body.memo || `Perolehan aset tetap ${number}`,
    source: number,
    userId: ctx.userId,
    lines: [
      { accountId: assetAccountId, debit: fmt(cost) },
      { accountId: creditAccountId, credit: fmt(cost) },
    ],
  });
  await db.query(
    `INSERT INTO fixed_assets
       (id, company_id, number, name, acquisition_date, cost, salvage_value, useful_life_months, method,
        asset_account_id, accum_account_id, depr_account_id, journal_id, status, memo, location, category_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'ACTIVE',$14,$15,$16)`,
    [
      id, ctx.companyId, number, String(body.name).trim(), acquisitionDate, fmt(cost), fmt(salvage),
      usefulLifeMonths, method, assetAccountId, accumAccountId, deprAccountId, journal.id, body.memo ?? "", location,
      category ? category.id : null,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "fixed_asset",
    entityId: id,
    detail: { number, journal: journal.number },
  });
  return {
    id,
    number,
    name: String(body.name).trim(),
    acquisition_date: acquisitionDate,
    cost: fmt(cost),
    salvage_value: fmt(salvage),
    useful_life_months: usefulLifeMonths,
    method,
    asset_account_id: assetAccountId,
    accum_account_id: accumAccountId,
    depr_account_id: deprAccountId,
    journal_id: journal.id,
    journalNumber: journal.number,
    status: "ACTIVE",
    months_depreciated: 0,
    memo: body.memo ?? "",
    location,
    category_id: category ? category.id : null,
    category_name: category ? category.name : null,
  };
}

export async function createFixedAssetFromStock(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    itemId?: string;
    warehouseId?: string;
    qty?: string | number;
    cost?: string | number;
    unitCost?: string | number;
    stockAccountId?: string;
    name?: string;
    acquisitionDate?: string;
    salvageValue?: string | number;
    usefulLifeMonths?: number;
    method?: string;
    assetAccountId?: string;
    accumAccountId?: string;
    deprAccountId?: string;
    location?: string;
    memo?: string;
    categoryId?: string;
  },
) {
  if (!body?.itemId) throw new LedgerError("itemId required", 400);
  if (!body?.warehouseId) throw new LedgerError("warehouseId required", 400);
  const qty = positive(body.qty, "qty");
  const item = await getItemRow(db, ctx.companyId, body.itemId);
  await getWarehouseRow(db, ctx.companyId, body.warehouseId);
  const stock = await getStockState(db, ctx.companyId, body.itemId, body.warehouseId);
  if (stock.qty < qty) throw new LedgerError("Insufficient stock", 400);

  let cost: bigint;
  let unitCost: bigint;
  const hasCost = body.cost !== undefined && body.cost !== null && body.cost !== "";
  const hasUnitCost = body.unitCost !== undefined && body.unitCost !== null && body.unitCost !== "";
  if (hasCost) {
    cost = positive(body.cost, "cost");
    unitCost = divAmount(cost, qty);
  } else {
    unitCost = hasUnitCost ? nonNegative(body.unitCost, "unitCost") : stock.avg;
    cost = mulAmount(qty, unitCost);
    if (cost <= 0n) throw new LedgerError("cost must be greater than 0", 400);
  }

  const stockAccountId = await resolveAccount(db, ctx.companyId, body.stockAccountId, "1300");
  const asset = await createFixedAsset(db, ctx, {
    name: body.name && String(body.name).trim() ? body.name : item.name,
    acquisitionDate: body.acquisitionDate,
    cost: fmt(cost),
    salvageValue: body.salvageValue,
    usefulLifeMonths: body.usefulLifeMonths,
    method: body.method,
    assetAccountId: body.assetAccountId,
    accumAccountId: body.accumAccountId,
    deprAccountId: body.deprAccountId,
    creditAccountId: stockAccountId,
    location: body.location,
    memo: body.memo,
    categoryId: body.categoryId,
  });
  await db.query(
    `UPDATE fixed_assets SET item_id = $1, warehouse_id = $2, qty = $3 WHERE id = $4 AND company_id = $5`,
    [item.id, body.warehouseId, fmt(qty), asset.id, ctx.companyId],
  );
  await insertItemMovement(db, {
    companyId: ctx.companyId,
    itemId: item.id,
    warehouseId: body.warehouseId,
    type: "OUT",
    date: asset.acquisition_date,
    qty,
    unitCost,
    amount: cost,
    refType: "fixed_asset",
    refId: asset.id,
    journalId: asset.journal_id,
    memo: body.memo || `Konversi stok ke aset tetap ${asset.number}`,
  });
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "fixed_asset_stock",
    entityId: asset.id,
    detail: { number: asset.number, itemId: item.id, warehouseId: body.warehouseId, qty: fmt(qty), cost: fmt(cost) },
  });
  return getFixedAsset(db, ctx.companyId, asset.id);
}

export async function convertFixedAssetToStock(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: {
    warehouseId?: string;
    date?: string;
    qty?: string | number;
    stockAccountId?: string;
    memo?: string;
  },
) {
  const r = await db.query<{
    id: string; number: string; status: string; item_id: string | null; warehouse_id: string | null;
    qty: string | null; cost: string; asset_account_id: string;
  }>(
    `SELECT id, number, status, item_id, warehouse_id, qty, cost, asset_account_id
       FROM fixed_assets WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const asset = r.rows[0];
  if (!asset) throw new LedgerError("Fixed asset not found", 404);
  if (asset.status !== "ACTIVE") throw new LedgerError("Fixed asset is not ACTIVE", 400);
  const accumulated = await accumulatedFor(db, ctx.companyId, id);
  if (accumulated > 0n) throw new LedgerError("Cannot convert depreciated asset to stock", 400);
  if (!asset.item_id) throw new LedgerError("Fixed asset is not linked to an item", 400);
  const warehouseId = body?.warehouseId ?? asset.warehouse_id;
  if (!warehouseId) throw new LedgerError("warehouseId required", 400);
  await getWarehouseRow(db, ctx.companyId, warehouseId);
  const date = body?.date ? validDate(body.date, "date") : today();
  const qty = body?.qty !== undefined && body?.qty !== null && body?.qty !== ""
    ? positive(body.qty, "qty")
    : (asset.qty ? dec(asset.qty) : 1n);
  if (qty <= 0n) throw new LedgerError("qty required", 400);
  const cost = dec(asset.cost);
  const unitCost = divAmount(cost, qty);
  const stockAccountId = await resolveAccount(db, ctx.companyId, body?.stockAccountId, "1300");
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date,
    memo: body?.memo || `Konversi aset tetap ${asset.number} ke stok`,
    source: "JV",
    userId: ctx.userId,
    lines: [
      { accountId: stockAccountId, debit: fmt(cost) },
      { accountId: asset.asset_account_id, credit: fmt(cost) },
    ],
  });
  await insertItemMovement(db, {
    companyId: ctx.companyId,
    itemId: asset.item_id,
    warehouseId,
    type: "IN",
    date,
    qty,
    unitCost,
    amount: cost,
    refType: "fixed_asset_return",
    refId: asset.id,
    journalId: journal.id,
    memo: body?.memo || `Konversi aset tetap ${asset.number} ke stok`,
  });
  await db.query(
    `UPDATE fixed_assets
        SET status = 'DISPOSED', disposal_date = $1, disposal_proceeds = $2, disposal_gain_loss = '0'
      WHERE id = $3 AND company_id = $4`,
    [date, fmt(cost), asset.id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CONVERT",
    entity: "fixed_asset_stock",
    entityId: asset.id,
    detail: { number: asset.number, itemId: asset.item_id, warehouseId, qty: fmt(qty), cost: fmt(cost), journal: journal.number },
  });
  const updated = await getFixedAsset(db, ctx.companyId, id);
  return {
    ...updated,
    returnWarehouseId: warehouseId,
    returnQty: fmt(qty),
    returnUnitCost: fmt(unitCost),
    journalNumber: journal.number,
  };
}

export async function listFixedAssets(db: Queryable, companyId: string) {
  const r = await db.query<Record<string, unknown> & { id: string; cost: string; accumulated_depreciation: string }>(
    `SELECT fa.id, fa.number, fa.name, fa.acquisition_date, fa.cost, fa.salvage_value,
            fa.useful_life_months, fa.method, fa.asset_account_id, fa.accum_account_id,
            fa.depr_account_id, fa.journal_id, fa.status, fa.months_depreciated,
            fa.disposal_date, fa.disposal_proceeds, fa.disposal_gain_loss, fa.memo, fa.location, fa.created_at,
            fa.category_id, fa.item_id, fa.warehouse_id, fa.qty,
            ac.name AS category_name, ac.asset_type AS category_type,
            i.code AS item_code, i.name AS item_name, w.name AS warehouse_name,
            COALESCE((SELECT SUM(l.amount) FROM depreciation_run_lines l
                        JOIN depreciation_runs dr ON dr.id = l.run_id
                       WHERE l.asset_id = fa.id AND l.company_id = fa.company_id
                         AND dr.status = 'POSTED'), 0) AS accumulated_depreciation
       FROM fixed_assets fa
       LEFT JOIN asset_categories ac ON ac.id = fa.category_id
       LEFT JOIN items i ON i.id = fa.item_id
       LEFT JOIN warehouses w ON w.id = fa.warehouse_id
      WHERE fa.company_id = $1 ORDER BY fa.number DESC`,
    [companyId],
  );
  const data = r.rows.map((row) => {
    const cost = dec(row.cost);
    const accumulated = dec(row.accumulated_depreciation);
    return {
      ...row,
      accumulated_depreciation: fmt(accumulated),
      book_value: fmt(cost - accumulated),
    };
  });
  return { data };
}

export async function getFixedAsset(db: Queryable, companyId: string, id: string) {
  const r = await db.query<Record<string, unknown> & { cost: string; accumulated_depreciation: string }>(
    `SELECT fa.id, fa.number, fa.name, fa.acquisition_date, fa.cost, fa.salvage_value,
            fa.useful_life_months, fa.method, fa.asset_account_id, fa.accum_account_id,
            fa.depr_account_id, fa.journal_id, fa.status, fa.months_depreciated,
            fa.disposal_date, fa.disposal_proceeds, fa.disposal_gain_loss, fa.memo, fa.location, fa.created_at,
            fa.category_id, fa.item_id, fa.warehouse_id, fa.qty,
            ac.name AS category_name, ac.asset_type AS category_type,
            i.code AS item_code, i.name AS item_name, w.name AS warehouse_name,
            COALESCE((SELECT SUM(l.amount) FROM depreciation_run_lines l
                        JOIN depreciation_runs dr ON dr.id = l.run_id
                       WHERE l.asset_id = fa.id AND l.company_id = fa.company_id
                         AND dr.status = 'POSTED'), 0) AS accumulated_depreciation
       FROM fixed_assets fa
       LEFT JOIN asset_categories ac ON ac.id = fa.category_id
       LEFT JOIN items i ON i.id = fa.item_id
       LEFT JOIN warehouses w ON w.id = fa.warehouse_id
      WHERE fa.id = $1 AND fa.company_id = $2`,
    [id, companyId],
  );
  const fa = r.rows[0];
  if (!fa) throw new LedgerError("Fixed asset not found", 404);
  const cost = dec(fa.cost);
  const accumulated = dec(fa.accumulated_depreciation);
  const history = await db.query(
    `SELECT dr.id AS run_id, dr.number AS run_number, dr.date, l.months, l.amount
       FROM depreciation_run_lines l
       JOIN depreciation_runs dr ON dr.id = l.run_id
      WHERE l.company_id = $1 AND l.asset_id = $2 AND dr.status = 'POSTED'
      ORDER BY dr.date, dr.number`,
    [companyId, id],
  );
  return {
    ...fa,
    accumulated_depreciation: fmt(accumulated),
    book_value: fmt(cost - accumulated),
    history: history.rows,
  };
}

// ---------------------------------------------------------- Depreciation

export async function createDepreciationRun(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { date?: string; memo?: string; assetIds?: string[] },
) {
  const date = validDate(body?.date, "date");
  const endOfMonth = monthEnd(date);
  const runYM = yearMonth(date);

  let assets: {
    id: string; number: string; acquisition_date: string; cost: string; salvage_value: string;
    useful_life_months: number; method: string; accum_account_id: string; depr_account_id: string;
    months_depreciated: number; status: string;
  }[] = [];
  if (Array.isArray(body.assetIds) && body.assetIds.length > 0) {
    for (const aid of body.assetIds) {
      const r = await db.query<(typeof assets)[number]>(
        `SELECT id, number, acquisition_date::text AS acquisition_date, cost, salvage_value, useful_life_months, method,
                accum_account_id, depr_account_id, months_depreciated, status
           FROM fixed_assets WHERE id = $1 AND company_id = $2`,
        [aid, ctx.companyId],
      );
      if (!r.rows.length) throw new LedgerError("Fixed asset not found", 404);
      assets.push(r.rows[0]);
    }
  } else {
    const r = await db.query<(typeof assets)[number]>(
      `SELECT id, number, acquisition_date::text AS acquisition_date, cost, salvage_value, useful_life_months, method,
              accum_account_id, depr_account_id, months_depreciated, status
         FROM fixed_assets WHERE company_id = $1 AND status = 'ACTIVE' ORDER BY number`,
      [ctx.companyId],
    );
    assets = r.rows;
  }

  const prepared: {
    assetId: string; months: number; amount: bigint; depr: string; accum: string;
  }[] = [];
  for (const a of assets) {
    if (a.status !== "ACTIVE") continue;
    if (a.acquisition_date > endOfMonth) continue;
    const acqYM = yearMonth(a.acquisition_date);
    const elapsedRaw = (runYM.y - acqYM.y) * 12 + (runYM.m - acqYM.m) + 1;
    const elapsed = Math.min(Math.max(elapsedRaw, 0), a.useful_life_months);
    const cost = dec(a.cost);
    const salvage = dec(a.salvage_value);
    const accumulated = await accumulatedFor(db, ctx.companyId, a.id);
    if (accumulated >= cost - salvage) continue;
    const remainingLife = a.useful_life_months - a.months_depreciated;
    let monthsToRun = Math.min(elapsed - a.months_depreciated, remainingLife);
    if (monthsToRun <= 0) continue;

    let amount = 0n;
    let accumSoFar = accumulated;
    let monthsSoFar = a.months_depreciated;
    for (let i = 0; i < monthsToRun; i++) {
      const m = monthlyDepreciation(a.method, cost, salvage, a.useful_life_months, monthsSoFar, accumSoFar);
      if (m <= 0n) break;
      amount += m;
      accumSoFar += m;
      monthsSoFar += 1;
    }
    if (monthsSoFar === a.months_depreciated) continue;
    prepared.push({
      assetId: a.id,
      months: monthsSoFar - a.months_depreciated,
      amount,
      depr: a.depr_account_id,
      accum: a.accum_account_id,
    });
  }

  const total = prepared.reduce((acc, p) => acc + p.amount, 0n);
  if (total <= 0n || prepared.length === 0) throw new LedgerError("No depreciable assets", 400);

  const number = await nextNumber(db, ctx.companyId, "DEP", "depreciation_runs", undefined, ctx.userId);
  const id = randomUUID();

  const groups = new Map<string, { depr: string; accum: string; amount: bigint }>();
  for (const p of prepared) {
    const key = `${p.depr}|${p.accum}`;
    const g = groups.get(key);
    if (g) g.amount += p.amount;
    else groups.set(key, { depr: p.depr, accum: p.accum, amount: p.amount });
  }
  const lines: { accountId: string; debit?: string; credit?: string }[] = [];
  for (const g of groups.values()) {
    lines.push({ accountId: g.depr, debit: fmt(g.amount) });
    lines.push({ accountId: g.accum, credit: fmt(g.amount) });
  }
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date,
    memo: body.memo || `Penyusutan ${number}`,
    source: number,
    userId: ctx.userId,
    lines,
  });

  await db.query(
    `INSERT INTO depreciation_runs (id, company_id, number, date, status, journal_id, memo)
     VALUES ($1,$2,$3,$4,'POSTED',$5,$6)`,
    [id, ctx.companyId, number, date, journal.id, body.memo ?? ""],
  );
  for (const p of prepared) {
    await db.query(
      `INSERT INTO depreciation_run_lines (id, company_id, run_id, asset_id, months, amount)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [randomUUID(), ctx.companyId, id, p.assetId, p.months, fmt(p.amount)],
    );
    await db.query(
      `UPDATE fixed_assets SET months_depreciated = months_depreciated + $1
        WHERE id = $2 AND company_id = $3`,
      [p.months, p.assetId, ctx.companyId],
    );
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "depreciation_run",
    entityId: id,
    detail: { number, total: fmt(total), journal: journal.number },
  });
  return {
    id,
    number,
    date,
    status: "POSTED",
    journal_id: journal.id,
    journalNumber: journal.number,
    total: fmt(total),
    memo: body.memo ?? "",
    lines: prepared.map((p) => ({
      asset_id: p.assetId,
      months: p.months,
      amount: fmt(p.amount),
    })),
  };
}

export async function listDepreciationRuns(db: Queryable, companyId: string) {
  const r = await db.query(
    `SELECT dr.id, dr.number, dr.date, dr.status, dr.journal_id, dr.memo, dr.created_at
       FROM depreciation_runs dr WHERE dr.company_id = $1 ORDER BY dr.date DESC, dr.number DESC`,
    [companyId],
  );
  return { data: r.rows };
}

export async function voidDepreciationRun(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const r = await db.query<{ id: string; number: string; status: string; journal_id: string | null }>(
    `SELECT id, number, status, journal_id FROM depreciation_runs WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const run = r.rows[0];
  if (!run) throw new LedgerError("Depreciation run not found", 404);
  if (run.status !== "POSTED") throw new LedgerError("Depreciation run is not POSTED", 400);
  const disposed = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM depreciation_run_lines l
       JOIN fixed_assets fa ON fa.id = l.asset_id
      WHERE l.run_id = $1 AND l.company_id = $2 AND fa.status = 'DISPOSED'`,
    [id, ctx.companyId],
  );
  if ((disposed.rows[0]?.n ?? 0) > 0) {
    throw new LedgerError("Cannot void run containing DISPOSED assets", 400);
  }
  const lines = await db.query<{ asset_id: string; months: number }>(
    `SELECT asset_id, months FROM depreciation_run_lines WHERE run_id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  let reversalNumber: string | null = null;
  if (run.journal_id) {
    const rev = await reverseJournal(db, ctx.companyId, run.journal_id, {
      userId: ctx.userId,
      memo: `Reversal of depreciation run ${run.number}`,
    });
    reversalNumber = rev.number;
  }
  await db.query(`UPDATE depreciation_runs SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [
    id, ctx.companyId,
  ]);
  for (const l of lines.rows) {
    await db.query(
      `UPDATE fixed_assets SET months_depreciated = GREATEST(months_depreciated - $1, 0)
        WHERE id = $2 AND company_id = $3`,
      [l.months, l.asset_id, ctx.companyId],
    );
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "depreciation_run",
    entityId: id,
    detail: { number: run.number, reversal: reversalNumber },
  });
  return { id, number: run.number, status: "VOID", reversalNumber };
}

// ------------------------------------------------------------- Dispose

export async function disposeFixedAsset(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { date?: string; proceeds?: string | number; proceedsAccountId?: string },
) {
  const date = validDate(body?.date, "date");
  const proceeds = body?.proceeds === undefined || body?.proceeds === null || body?.proceeds === ""
    ? 0n
    : nonNegative(body.proceeds, "proceeds");
  const r = await db.query<{
    id: string; number: string; status: string; cost: string; asset_account_id: string;
  }>(
    `SELECT id, number, status, cost, asset_account_id FROM fixed_assets WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const fa = r.rows[0];
  if (!fa) throw new LedgerError("Fixed asset not found", 404);
  if (fa.status !== "ACTIVE") throw new LedgerError("Fixed asset is not ACTIVE", 400);
  const proceedsAccountId = await resolveAccount(db, ctx.companyId, body.proceedsAccountId, "1110");
  const lossAccountId = await accountIdByCode(db, ctx.companyId, "6900");
  const gainAccountId = await accountIdByCode(db, ctx.companyId, "4200");

  const cost = dec(fa.cost);
  const accumulated = await accumulatedFor(db, ctx.companyId, id);
  const nbv = cost - accumulated;
  const gainLoss = proceeds - nbv;

  const lines: { accountId: string; debit?: string; credit?: string }[] = [];
  if (proceeds > 0n) lines.push({ accountId: proceedsAccountId, debit: fmt(proceeds) });
  if (accumulated > 0n) lines.push({ accountId: await accumAccountOf(db, ctx.companyId, id), debit: fmt(accumulated) });
  if (gainLoss < 0n) lines.push({ accountId: lossAccountId, debit: fmt(-gainLoss) });
  lines.push({ accountId: fa.asset_account_id, credit: fmt(cost) });
  if (gainLoss > 0n) lines.push({ accountId: gainAccountId, credit: fmt(gainLoss) });

  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date,
    memo: `Pelepasan aset tetap ${fa.number}`,
    source: fa.number,
    userId: ctx.userId,
    lines,
  });
  await db.query(
    `UPDATE fixed_assets
        SET status = 'DISPOSED', disposal_date = $1, disposal_proceeds = $2, disposal_gain_loss = $3,
            disposal_journal_id = $6
      WHERE id = $4 AND company_id = $5`,
    [date, fmt(proceeds), fmt(gainLoss), id, ctx.companyId, journal.id],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "DISPOSE",
    entity: "fixed_asset",
    entityId: id,
    detail: { number: fa.number, proceeds: fmt(proceeds), gainLoss: fmt(gainLoss), journal: journal.number },
  });
  return {
    id,
    number: fa.number,
    status: "DISPOSED",
    disposal_date: date,
    disposal_proceeds: fmt(proceeds),
    disposal_gain_loss: fmt(gainLoss),
    journal_id: journal.id,
    journalNumber: journal.number,
  };
}

async function accumAccountOf(db: Queryable, companyId: string, assetId: string): Promise<string> {
  const r = await db.query<{ accum_account_id: string }>(
    `SELECT accum_account_id FROM fixed_assets WHERE id = $1 AND company_id = $2`,
    [assetId, companyId],
  );
  return r.rows[0].accum_account_id;
}

export async function voidFixedAsset(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const r = await db.query<{
    id: string; number: string; status: string; journal_id: string | null;
  }>(
    `SELECT id, number, status, journal_id FROM fixed_assets WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const fa = r.rows[0];
  if (!fa) throw new LedgerError("Fixed asset not found", 404);
  if (fa.status !== "ACTIVE") throw new LedgerError("Fixed asset is not ACTIVE", 400);
  const accumulated = await accumulatedFor(db, ctx.companyId, id);
  if (accumulated > 0n) throw new LedgerError("Cannot void asset with posted depreciation", 400);
  let reversalNumber: string | null = null;
  if (fa.journal_id) {
    const rev = await reverseJournal(db, ctx.companyId, fa.journal_id, {
      userId: ctx.userId,
      memo: `Reversal of fixed asset ${fa.number}`,
    });
    reversalNumber = rev.number;
  }
  await db.query(`UPDATE fixed_assets SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [
    id, ctx.companyId,
  ]);
  await deleteMovementsByRef(db, ctx.companyId, "fixed_asset", id);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "fixed_asset",
    entityId: id,
    detail: { number: fa.number, reversal: reversalNumber },
  });
  return { id, number: fa.number, status: "VOID", reversalNumber };
}

// --------------------------------------------------- Location & movements

export async function moveFixedAsset(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { date?: string; toLocation?: string; memo?: string },
) {
  const date = validDate(body?.date, "date");
  const r = await db.query<{ id: string; number: string; status: string; location: string }>(
    `SELECT id, number, status, location FROM fixed_assets WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const fa = r.rows[0];
  if (!fa) throw new LedgerError("Fixed asset not found", 404);
  if (fa.status !== "ACTIVE") throw new LedgerError("Only active assets can be moved", 400);
  const toLocation = typeof body?.toLocation === "string" ? body.toLocation.trim() : "";
  if (!toLocation) throw new LedgerError("toLocation required", 400);
  if (toLocation === fa.location) throw new LedgerError("toLocation must differ from current location", 400);
  const movementId = randomUUID();
  await db.query(`UPDATE fixed_assets SET location = $1 WHERE id = $2 AND company_id = $3`, [
    toLocation, id, ctx.companyId,
  ]);
  await db.query(
    `INSERT INTO asset_movements (id, company_id, asset_id, date, from_location, to_location, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [movementId, ctx.companyId, id, date, fa.location, toLocation, body.memo ?? ""],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "MOVE",
    entity: "fixed_asset",
    entityId: id,
    detail: { number: fa.number, fromLocation: fa.location, toLocation, date },
  });
  return {
    assetId: id,
    number: fa.number,
    date,
    fromLocation: fa.location,
    toLocation,
    memo: body.memo ?? "",
    location: toLocation,
  };
}

export async function listAssetMovements(db: Queryable, companyId: string, assetId: string) {
  const fa = await db.query<{ id: string }>(
    `SELECT id FROM fixed_assets WHERE id = $1 AND company_id = $2`,
    [assetId, companyId],
  );
  if (!fa.rows.length) throw new LedgerError("Fixed asset not found", 404);
  const r = await db.query<{
    id: string; date: string; from_location: string; to_location: string; memo: string; created_at: string;
  }>(
    `SELECT id, date::text AS date, from_location, to_location, memo, created_at
       FROM asset_movements WHERE company_id = $1 AND asset_id = $2
      ORDER BY date DESC, created_at DESC`,
    [companyId, assetId],
  );
  return {
    data: r.rows.map((m) => ({
      id: m.id,
      date: m.date,
      fromLocation: m.from_location,
      toLocation: m.to_location,
      memo: m.memo,
      createdAt: m.created_at,
    })),
  };
}


// --------------------------------------------------- Categories (F30)

export interface AssetCategoryRow {
  id: string;
  company_id: string;
  name: string;
  asset_type: string;
  method: string;
  useful_life_months: number;
  asset_account_id: string | null;
  accum_account_id: string | null;
  depr_account_id: string | null;
  is_active: boolean;
  tax_asset_group: string;
  tax_useful_life_months: number | null;
  tax_method: string | null;
  created_at: string;
}

function categoryJson(c: AssetCategoryRow) {
  return {
    id: c.id,
    name: c.name,
    assetType: c.asset_type,
    method: c.method,
    usefulLifeMonths: c.useful_life_months,
    assetAccountId: c.asset_account_id,
    accumAccountId: c.accum_account_id,
    deprAccountId: c.depr_account_id,
    taxAssetGroup: c.tax_asset_group ?? "",
    taxUsefulLifeMonths: c.tax_useful_life_months ?? null,
    taxMethod: c.tax_method ?? null,
    isActive: c.is_active,
    createdAt: c.created_at,
  };
}

async function getAssetCategoryRow(db: Queryable, companyId: string, id: string): Promise<AssetCategoryRow> {
  const r = await db.query<AssetCategoryRow>(
    `SELECT id, company_id, name, asset_type, method, useful_life_months,
            asset_account_id, accum_account_id, depr_account_id,
            tax_asset_group, tax_useful_life_months, tax_method, is_active, created_at
       FROM asset_categories WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Asset category not found", 404);
  return r.rows[0];
}

function normalizeAssetType(v: unknown): string {
  const t = String(v ?? "TANGIBLE").trim().toUpperCase();
  if (t !== "TANGIBLE" && t !== "INTANGIBLE") throw new LedgerError("assetType must be TANGIBLE or INTANGIBLE", 400);
  return t;
}

function normalizeAssetMethod(v: unknown): string {
  const m = String(v ?? "SL").trim().toUpperCase();
  if (m !== "SL" && m !== "DDB" && m !== "SYD") throw new LedgerError("method must be SL, DDB or SYD", 400);
  return m;
}

function normalizeTaxAssetGroup(v: unknown): string {
  const g = String(v ?? "").trim();
  if (g.length > 30) throw new LedgerError("taxAssetGroup too long", 400);
  return g;
}

function normalizeTaxUsefulLife(v: unknown): number | null {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 1200) throw new LedgerError("taxUsefulLifeMonths must be positive integer", 400);
  return n;
}

function normalizeTaxMethod(v: unknown): string | null {
  if (v === undefined || v === null || v === "") return null;
  const m = String(v).trim().toUpperCase();
  if (m !== "SL" && m !== "DDB") throw new LedgerError("taxMethod must be SL or DDB", 400);
  return m;
}

async function optionalAccount(db: Queryable, companyId: string, id: unknown): Promise<string | null> {
  if (id === undefined || id === null || id === "") return null;
  return accountById(db, companyId, String(id));
}

export async function listAssetCategories(db: Queryable, companyId: string) {
  const r = await db.query<AssetCategoryRow>(
    `SELECT id, company_id, name, asset_type, method, useful_life_months,
            asset_account_id, accum_account_id, depr_account_id,
            tax_asset_group, tax_useful_life_months, tax_method, is_active, created_at
       FROM asset_categories WHERE company_id = $1 ORDER BY name`,
    [companyId],
  );
  return { data: r.rows.map(categoryJson) };
}

export async function createAssetCategory(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    name?: string;
    assetType?: string;
    method?: string;
    usefulLifeMonths?: number;
    assetAccountId?: string;
    accumAccountId?: string;
    deprAccountId?: string;
    taxAssetGroup?: string;
    taxUsefulLifeMonths?: number | string | null;
    taxMethod?: string | null;
  },
) {
  const name = String(body?.name ?? "").trim();
  if (!name) throw new LedgerError("name required", 400);
  const usefulLifeMonths = positiveInt(body.usefulLifeMonths, "usefulLifeMonths");
  const assetType = normalizeAssetType(body.assetType);
  const method = normalizeAssetMethod(body.method);
  const taxAssetGroup = normalizeTaxAssetGroup(body.taxAssetGroup);
  const taxUsefulLifeMonths = normalizeTaxUsefulLife(body.taxUsefulLifeMonths);
  const taxMethod = normalizeTaxMethod(body.taxMethod);
  const dup = await db.query(`SELECT 1 FROM asset_categories WHERE company_id = $1 AND name = $2`, [ctx.companyId, name]);
  if (dup.rows.length) throw new LedgerError("Asset category name already exists", 400);
  const assetAccountId = await optionalAccount(db, ctx.companyId, body.assetAccountId);
  const accumAccountId = await optionalAccount(db, ctx.companyId, body.accumAccountId);
  const deprAccountId = await optionalAccount(db, ctx.companyId, body.deprAccountId);
  const id = randomUUID();
  await db.query(
    `INSERT INTO asset_categories
       (id, company_id, name, asset_type, method, useful_life_months, asset_account_id, accum_account_id,
        depr_account_id, tax_asset_group, tax_useful_life_months, tax_method, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,true)`,
    [id, ctx.companyId, name, assetType, method, usefulLifeMonths, assetAccountId, accumAccountId, deprAccountId,
     taxAssetGroup, taxUsefulLifeMonths, taxMethod],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "CREATE", entity: "asset_category", entityId: id, detail: { name } });
  return categoryJson(await getAssetCategoryRow(db, ctx.companyId, id));
}

export async function updateAssetCategory(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: {
    name?: string;
    assetType?: string;
    method?: string;
    usefulLifeMonths?: number;
    assetAccountId?: string | null;
    accumAccountId?: string | null;
    deprAccountId?: string | null;
    taxAssetGroup?: string;
    taxUsefulLifeMonths?: number | string | null;
    taxMethod?: string | null;
    isActive?: boolean;
  },
) {
  const cur = await getAssetCategoryRow(db, ctx.companyId, id);
  const name = body.name === undefined ? cur.name : String(body.name).trim();
  if (!name) throw new LedgerError("name required", 400);
  if (name !== cur.name) {
    const dup = await db.query(`SELECT 1 FROM asset_categories WHERE company_id = $1 AND name = $2 AND id <> $3`, [ctx.companyId, name, id]);
    if (dup.rows.length) throw new LedgerError("Asset category name already exists", 400);
  }
  const usefulLifeMonths = body.usefulLifeMonths === undefined ? cur.useful_life_months : positiveInt(body.usefulLifeMonths, "usefulLifeMonths");
  const assetType = body.assetType === undefined ? cur.asset_type : normalizeAssetType(body.assetType);
  const method = body.method === undefined ? cur.method : normalizeAssetMethod(body.method);
  const assetAccountId = body.assetAccountId === undefined ? cur.asset_account_id : await optionalAccount(db, ctx.companyId, body.assetAccountId);
  const accumAccountId = body.accumAccountId === undefined ? cur.accum_account_id : await optionalAccount(db, ctx.companyId, body.accumAccountId);
  const deprAccountId = body.deprAccountId === undefined ? cur.depr_account_id : await optionalAccount(db, ctx.companyId, body.deprAccountId);
  const taxAssetGroup = body.taxAssetGroup === undefined ? cur.tax_asset_group : normalizeTaxAssetGroup(body.taxAssetGroup);
  const taxUsefulLifeMonths = body.taxUsefulLifeMonths === undefined ? cur.tax_useful_life_months : normalizeTaxUsefulLife(body.taxUsefulLifeMonths);
  const taxMethod = body.taxMethod === undefined ? cur.tax_method : normalizeTaxMethod(body.taxMethod);
  const isActive = body.isActive === undefined ? cur.is_active : body.isActive === true;
  await db.query(
    `UPDATE asset_categories
        SET name = $1, asset_type = $2, method = $3, useful_life_months = $4,
            asset_account_id = $5, accum_account_id = $6, depr_account_id = $7,
            tax_asset_group = $11, tax_useful_life_months = $12, tax_method = $13, is_active = $8
      WHERE id = $9 AND company_id = $10`,
    [name, assetType, method, usefulLifeMonths, assetAccountId, accumAccountId, deprAccountId, isActive, id, ctx.companyId,
     taxAssetGroup, taxUsefulLifeMonths, taxMethod],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "UPDATE", entity: "asset_category", entityId: id, detail: { name } });
  return categoryJson(await getAssetCategoryRow(db, ctx.companyId, id));
}

export async function deleteAssetCategory(db: Queryable, ctx: { companyId: string; userId: string }, id: string) {
  await getAssetCategoryRow(db, ctx.companyId, id);
  const used = await db.query(`SELECT 1 FROM fixed_assets WHERE company_id = $1 AND category_id = $2 LIMIT 1`, [ctx.companyId, id]);
  if (used.rows.length) throw new LedgerError("Asset category is used by fixed assets", 400);
  await db.query(`DELETE FROM asset_categories WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "DELETE", entity: "asset_category", entityId: id, detail: {} });
  return { deleted: true, id };
}

// ------------------------------------------------ Adjustments (F30)

export async function createAssetAdjustment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  assetId: string,
  body: { date?: string; amount?: string | number; accountId?: string; memo?: string },
) {
  const fa = await db.query<{
    id: string; number: string; name: string; cost: string; salvage_value: string;
    asset_account_id: string; status: string;
  }>(
    `SELECT id, number, name, cost, salvage_value, asset_account_id, status
       FROM fixed_assets WHERE id = $1 AND company_id = $2`,
    [assetId, ctx.companyId],
  );
  if (!fa.rows.length) throw new LedgerError("Fixed asset not found", 404);
  const asset = fa.rows[0];
  if (asset.status !== "ACTIVE") throw new LedgerError("Only ACTIVE fixed asset can be adjusted", 400);
  const date = validDate(body?.date, "date");
  if (body.amount === undefined || body.amount === null || body.amount === "") throw new LedgerError("amount required", 400);
  const amount = dec(body.amount as string | number);
  if (amount === 0n) throw new LedgerError("amount cannot be zero", 400);
  const newCost = dec(asset.cost) + amount;
  if (newCost <= 0n) throw new LedgerError("cost must be greater than 0", 400);
  const salvage = dec(asset.salvage_value);
  if (salvage >= newCost) throw new LedgerError("salvageValue must be less than cost", 400);
  const accountId = body.accountId
    ? await accountById(db, ctx.companyId, body.accountId)
    : await accountIdByCode(db, ctx.companyId, "3100");
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date,
    memo: body.memo || `Perubahan aset tetap ${asset.number}`,
    source: asset.number,
    userId: ctx.userId,
    lines: amount > 0n
      ? [
          { accountId: asset.asset_account_id, debit: fmt(amount) },
          { accountId, credit: fmt(amount) },
        ]
      : [
          { accountId, debit: fmt(-amount) },
          { accountId: asset.asset_account_id, credit: fmt(-amount) },
        ],
  });
  const id = randomUUID();
  await db.query(
    `INSERT INTO fixed_asset_adjustments (id, company_id, asset_id, date, amount, account_id, journal_id, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [id, ctx.companyId, assetId, date, fmt(amount), accountId, journal.id, body.memo ?? ""],
  );
  await db.query(
    `UPDATE fixed_assets SET cost = $1 WHERE id = $2 AND company_id = $3`,
    [fmt(newCost), assetId, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "ADJUST",
    entity: "fixed_asset",
    entityId: assetId,
    detail: { amount: fmt(amount), journal: journal.number },
  });
  return {
    id,
    assetId,
    assetNumber: asset.number,
    date,
    amount: fmt(amount),
    cost: fmt(newCost),
    accountId,
    journalId: journal.id,
    journalNumber: journal.number,
    memo: body.memo ?? "",
  };
}

export async function listAssetAdjustments(db: Queryable, companyId: string, assetId: string) {
  const fa = await db.query(`SELECT 1 FROM fixed_assets WHERE id = $1 AND company_id = $2`, [assetId, companyId]);
  if (!fa.rows.length) throw new LedgerError("Fixed asset not found", 404);
  const r = await db.query<{
    id: string; date: string; amount: string; account_id: string; journal_id: string | null;
    journal_number: string | null; memo: string; created_at: string;
  }>(
    `SELECT a.id, a.date::text AS date, a.amount, a.account_id, a.journal_id, j.number AS journal_number,
            a.memo, a.created_at
       FROM fixed_asset_adjustments a
       LEFT JOIN journals j ON j.id = a.journal_id
      WHERE a.company_id = $1 AND a.asset_id = $2
      ORDER BY a.date DESC, a.created_at DESC`,
    [companyId, assetId],
  );
  return {
    data: r.rows.map((a) => ({
      id: a.id,
      date: a.date,
      amount: a.amount,
      accountId: a.account_id,
      journalId: a.journal_id,
      journalNumber: a.journal_number,
      memo: a.memo,
      createdAt: a.created_at,
    })),
  };
}

// ------------------------------------------------ Summary report (F30)

export async function fixedAssetsSummaryReport(db: Queryable, companyId: string) {
  const base = `
    SELECT fa.id, fa.cost, fa.location, fa.category_id,
           COALESCE(c.name, 'Tanpa Kategori') AS category_name,
           COALESCE(c.asset_type, 'TANGIBLE') AS asset_type,
           COALESCE((SELECT SUM(l.amount) FROM depreciation_run_lines l
                        JOIN depreciation_runs dr ON dr.id = l.run_id
                       WHERE l.asset_id = fa.id AND l.company_id = fa.company_id
                         AND dr.status = 'POSTED'), 0) AS accumulated
      FROM fixed_assets fa
      LEFT JOIN asset_categories c ON c.id = fa.category_id
     WHERE fa.company_id = $1 AND fa.status <> 'VOID'`;
  const r = await db.query<{
    category_name: string; asset_type: string; location: string; cost: string; accumulated: string;
  }>(base, [companyId]);
  type Bucket = { key: string; label: string; assetCount: number; cost: bigint; accumulated: bigint };
  const cat = new Map<string, Bucket>();
  const loc = new Map<string, Bucket>();
  let totalCost = 0n;
  let totalAccum = 0n;
  for (const row of r.rows) {
    const cost = dec(row.cost);
    const accum = dec(row.accumulated);
    totalCost += cost;
    totalAccum += accum;
    const ck = row.category_name;
    const cprev = cat.get(ck) ?? { key: ck, label: ck, assetCount: 0, cost: 0n, accumulated: 0n };
    cprev.assetCount += 1;
    cprev.cost += cost;
    cprev.accumulated += accum;
    cat.set(ck, cprev);
    const lk = row.location || "";
    const lprev = loc.get(lk) ?? { key: lk, label: lk || "(Tanpa Lokasi)", assetCount: 0, cost: 0n, accumulated: 0n };
    lprev.assetCount += 1;
    lprev.cost += cost;
    lprev.accumulated += accum;
    loc.set(lk, lprev);
  }
  const fmtBucket = (b: Bucket) => ({
    key: b.key,
    label: b.label,
    assetCount: b.assetCount,
    cost: fmt(b.cost),
    accumulatedDepreciation: fmt(b.accumulated),
    bookValue: fmt(b.cost - b.accumulated),
  });
  return {
    byCategory: [...cat.values()].map(fmtBucket).sort((a, b) => a.label.localeCompare(b.label)),
    byLocation: [...loc.values()].map(fmtBucket).sort((a, b) => a.label.localeCompare(b.label)),
    total: {
      assetCount: r.rows.length,
      cost: fmt(totalCost),
      accumulatedDepreciation: fmt(totalAccum),
      bookValue: fmt(totalCost - totalAccum),
    },
  };
}
