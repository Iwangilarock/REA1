import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber, postJournal } from "../ledger.js";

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
  },
) {
  if (!body?.name || !String(body.name).trim()) throw new LedgerError("name required", 400);
  const acquisitionDate = validDate(body.acquisitionDate, "acquisitionDate");
  const cost = positive(body.cost, "cost");
  const salvage = body.salvageValue === undefined || body.salvageValue === null || body.salvageValue === ""
    ? 0n
    : nonNegative(body.salvageValue, "salvageValue");
  if (salvage >= cost) throw new LedgerError("salvageValue must be less than cost", 400);
  const usefulLifeMonths = positiveInt(body.usefulLifeMonths, "usefulLifeMonths");
  const method = body.method;
  if (method !== "SL" && method !== "DDB" && method !== "SYD") {
    throw new LedgerError("method must be SL, DDB or SYD", 400);
  }
  const assetAccountId = await resolveAccount(db, ctx.companyId, body.assetAccountId, "1500");
  const accumAccountId = await resolveAccount(db, ctx.companyId, body.accumAccountId, "1510");
  const deprAccountId = await resolveAccount(db, ctx.companyId, body.deprAccountId, "6300");
  const creditAccountId = await resolveAccount(db, ctx.companyId, body.creditAccountId, "1110");

  const location = typeof body.location === "string" ? body.location.trim() : "";
  const number = await nextNumber(db, ctx.companyId, "FA", "fixed_assets");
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
        asset_account_id, accum_account_id, depr_account_id, journal_id, status, memo, location)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'ACTIVE',$14,$15)`,
    [
      id, ctx.companyId, number, String(body.name).trim(), acquisitionDate, fmt(cost), fmt(salvage),
      usefulLifeMonths, method, assetAccountId, accumAccountId, deprAccountId, journal.id, body.memo ?? "", location,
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
  };
}

export async function listFixedAssets(db: Queryable, companyId: string) {
  const r = await db.query<Record<string, unknown> & { id: string; cost: string; accumulated_depreciation: string }>(
    `SELECT fa.id, fa.number, fa.name, fa.acquisition_date, fa.cost, fa.salvage_value,
            fa.useful_life_months, fa.method, fa.asset_account_id, fa.accum_account_id,
            fa.depr_account_id, fa.journal_id, fa.status, fa.months_depreciated,
            fa.disposal_date, fa.disposal_proceeds, fa.disposal_gain_loss, fa.memo, fa.location, fa.created_at,
            COALESCE((SELECT SUM(l.amount) FROM depreciation_run_lines l
                        JOIN depreciation_runs dr ON dr.id = l.run_id
                       WHERE l.asset_id = fa.id AND l.company_id = fa.company_id
                         AND dr.status = 'POSTED'), 0) AS accumulated_depreciation
       FROM fixed_assets fa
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
            COALESCE((SELECT SUM(l.amount) FROM depreciation_run_lines l
                        JOIN depreciation_runs dr ON dr.id = l.run_id
                       WHERE l.asset_id = fa.id AND l.company_id = fa.company_id
                         AND dr.status = 'POSTED'), 0) AS accumulated_depreciation
       FROM fixed_assets fa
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

  const number = await nextNumber(db, ctx.companyId, "DEP", "depreciation_runs");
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
        SET status = 'DISPOSED', disposal_date = $1, disposal_proceeds = $2, disposal_gain_loss = $3
      WHERE id = $4 AND company_id = $5`,
    [date, fmt(proceeds), fmt(gainLoss), id, ctx.companyId],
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
