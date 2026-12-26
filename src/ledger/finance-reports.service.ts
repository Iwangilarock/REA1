// F26.2: laporan keuangan lanjutan & buku besar pembantu (AR/AP, penerimaan/pembayaran,
// kartu DP, retur per barang, laba ditahan, perubahan ekuitas, arus kas multi, perbandingan periode).
import type { Queryable } from "../db.js";
import { dec, fmt, LedgerError } from "../ledger.js";
import {
  agingPayable,
  agingReceivable,
  balanceSheet,
  buildPeriodColumns,
  cashFlow,
  incomeStatement,
  pct2,
  requireDate,
  requireGranularity,
  requireRange,
} from "./reports.service.js";
import { budgetVariance } from "./misc.service.js";

type EntryType = "INVOICE" | "RETURN" | "DP_APPLICATION" | "RECEIPT" | "PAYMENT";

type SubLedgerEntry = {
  date: string;
  type: EntryType;
  number: string;
  party: string;
  description: string;
  debit: bigint;
  credit: bigint;
};

const ENTRY_ORDER: Record<EntryType, number> = {
  INVOICE: 1,
  RETURN: 2,
  DP_APPLICATION: 3,
  RECEIPT: 4,
  PAYMENT: 4,
};

function sortEntries(entries: SubLedgerEntry[]) {
  entries.sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      ENTRY_ORDER[a.type] - ENTRY_ORDER[b.type] ||
      a.number.localeCompare(b.number),
  );
}

function kindFilter(kindRaw: string | undefined): "" | "SALES" | "PURCHASE" {
  const kind = (kindRaw ?? "").trim().toUpperCase();
  if (kind && kind !== "SALES" && kind !== "PURCHASE") {
    throw new LedgerError("Invalid kind", 400);
  }
  return kind as "" | "SALES" | "PURCHASE";
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Buku besar pembantu piutang (kartu pelanggan).
 * Saldo berjalan = debit - credit (piutang). Opening = mutasi sebelum `from`.
 */
export async function arLedger(
  db: Queryable,
  companyId: string,
  customerRaw?: string,
  fromRaw?: string,
  toRaw?: string,
) {
  const { from, to } = requireRange(fromRaw, toRaw);
  const customer = (customerRaw ?? "").trim();
  const entries: SubLedgerEntry[] = [];
  const partyWhere = customer ? "AND customer_name = $2" : "";

  const invoices = await db.query<{ date: string; number: string; party: string; amount: string }>(
    `SELECT date::text AS date, number, customer_name AS party, total + tax_amount - withholding_amount AS amount
       FROM sales_invoices
      WHERE company_id = $1 AND status IN ('POSTED','PAID') ${partyWhere}`,
    customer ? [companyId, customer] : [companyId],
  );
  for (const r of invoices.rows) {
    entries.push({
      date: r.date,
      type: "INVOICE",
      number: r.number,
      party: r.party,
      description: `Faktur Penjualan ${r.number}`,
      debit: dec(r.amount),
      credit: 0n,
    });
  }

  const returns = await db.query<{
    date: string;
    number: string;
    party: string;
    total: string;
    tax_amount: string;
    exchange_total: string;
    exchange_tax_amount: string;
  }>(
    `SELECT date::text AS date, number, customer_name AS party, total, tax_amount,
            COALESCE(exchange_total,0) AS exchange_total,
            COALESCE(exchange_tax_amount,0) AS exchange_tax_amount
       FROM sales_returns
      WHERE company_id = $1 AND status = 'POSTED' AND refund_bank_account_id IS NULL ${partyWhere}`,
    customer ? [companyId, customer] : [companyId],
  );
  for (const r of returns.rows) {
    const diff =
      dec(r.total) + dec(r.tax_amount) - dec(r.exchange_total) - dec(r.exchange_tax_amount);
    if (diff === 0n) continue;
    entries.push({
      date: r.date,
      type: "RETURN",
      number: r.number,
      party: r.party,
      description: `Retur Penjualan ${r.number}`,
      debit: diff < 0n ? -diff : 0n,
      credit: diff > 0n ? diff : 0n,
    });
  }

  const dpParams: unknown[] = [companyId];
  const dpParty = customer ? "AND si.customer_name = $2" : "";
  if (customer) dpParams.push(customer);
  const dpApps = await db.query<{
    date: string;
    number: string;
    party: string;
    amount: string;
  }>(
    `SELECT a.date::text AS date, dp.number AS number, si.customer_name AS party, a.amount
       FROM down_payment_applications a
       JOIN sales_invoices si ON si.id = a.invoice_id
       JOIN sales_down_payments dp ON dp.id = a.down_payment_id
      WHERE a.company_id = $1 AND a.kind = 'SALES' AND a.status = 'POSTED' ${dpParty}`,
    dpParams,
  );
  for (const r of dpApps.rows) {
    entries.push({
      date: r.date,
      type: "DP_APPLICATION",
      number: r.number,
      party: r.party,
      description: `Aplikasi Uang Muka ${r.number}`,
      debit: 0n,
      credit: dec(r.amount),
    });
  }

  const receipts = await db.query<{
    date: string;
    number: string;
    party: string;
    amount: string;
  }>(
    `SELECT sr.date::text AS date, sr.number, si.customer_name AS party,
            CASE WHEN sr.currency_code = 'IDR' AND sr.base_amount = 0 AND sr.base_withholding = 0
                 THEN sr.amount ELSE sr.base_amount + sr.base_withholding END AS amount
       FROM sales_receipts sr
       JOIN sales_invoices si ON si.id = sr.invoice_id
      WHERE sr.company_id = $1 AND sr.status = 'POSTED' ${customer ? "AND si.customer_name = $2" : ""}`,
    customer ? [companyId, customer] : [companyId],
  );
  for (const r of receipts.rows) {
    entries.push({
      date: r.date,
      type: "RECEIPT",
      number: r.number,
      party: r.party,
      description: `Penerimaan Pembayaran ${r.number}`,
      debit: 0n,
      credit: dec(r.amount),
    });
  }

  sortEntries(entries);

  let opening = 0n;
  let debit = 0n;
  let credit = 0n;
  let balance = 0n;
  const rows: Record<string, string>[] = [];
  for (const e of entries) {
    const net = e.debit - e.credit;
    if (e.date < from) {
      opening += net;
      balance += net;
      continue;
    }
    if (e.date > to) break;
    balance += net;
    debit += e.debit;
    credit += e.credit;
    rows.push({
      date: e.date,
      type: e.type,
      number: e.number,
      party: e.party,
      description: e.description,
      debit: fmt(e.debit),
      credit: fmt(e.credit),
      balance: fmt(balance),
    });
  }

  const byPartyMap = new Map<string, { debit: bigint; credit: bigint; balance: bigint }>();
  for (const e of entries) {
    if (e.date > to) break;
    const p = byPartyMap.get(e.party) ?? { debit: 0n, credit: 0n, balance: 0n };
    p.balance += e.debit - e.credit;
    if (e.date >= from) {
      p.debit += e.debit;
      p.credit += e.credit;
    }
    byPartyMap.set(e.party, p);
  }
  const byCustomer = [...byPartyMap.entries()]
    .map(([party, v]) => ({
      customer: party,
      debit: fmt(v.debit),
      credit: fmt(v.credit),
      balance: fmt(v.balance),
    }))
    .sort((a, b) => a.customer.localeCompare(b.customer));

  return {
    from,
    to,
    customer: customer || null,
    openingBalance: fmt(opening),
    rows,
    totals: {
      debit: fmt(debit),
      credit: fmt(credit),
      closingBalance: fmt(balance),
    },
    byCustomer,
  };
}

/**
 * Buku besar pembantu utang (kartu pemasok).
 * Saldo berjalan = credit - debit (utang). Opening = mutasi sebelum `from`.
 */
export async function apLedger(
  db: Queryable,
  companyId: string,
  supplierRaw?: string,
  fromRaw?: string,
  toRaw?: string,
) {
  const { from, to } = requireRange(fromRaw, toRaw);
  const supplier = (supplierRaw ?? "").trim();
  const entries: SubLedgerEntry[] = [];
  const partyWhere = supplier ? "AND supplier_name = $2" : "";

  const invoices = await db.query<{ date: string; number: string; party: string; amount: string }>(
    `SELECT date::text AS date, number, supplier_name AS party, total + tax_amount AS amount
       FROM purchase_invoices
      WHERE company_id = $1 AND status IN ('POSTED','PAID') ${partyWhere}`,
    supplier ? [companyId, supplier] : [companyId],
  );
  for (const r of invoices.rows) {
    entries.push({
      date: r.date,
      type: "INVOICE",
      number: r.number,
      party: r.party,
      description: `Faktur Pembelian ${r.number}`,
      debit: 0n,
      credit: dec(r.amount),
    });
  }

  const returns = await db.query<{
    date: string;
    number: string;
    party: string;
    total: string;
    tax_amount: string;
    exchange_total: string;
    exchange_tax_amount: string;
  }>(
    `SELECT date::text AS date, number, supplier_name AS party, total, tax_amount,
            COALESCE(exchange_total,0) AS exchange_total,
            COALESCE(exchange_tax_amount,0) AS exchange_tax_amount
       FROM purchase_returns
      WHERE company_id = $1 AND status = 'POSTED' AND refund_bank_account_id IS NULL ${partyWhere}`,
    supplier ? [companyId, supplier] : [companyId],
  );
  for (const r of returns.rows) {
    const diff =
      dec(r.total) + dec(r.tax_amount) - dec(r.exchange_total) - dec(r.exchange_tax_amount);
    if (diff === 0n) continue;
    entries.push({
      date: r.date,
      type: "RETURN",
      number: r.number,
      party: r.party,
      description: `Retur Pembelian ${r.number}`,
      debit: diff > 0n ? diff : 0n,
      credit: diff < 0n ? -diff : 0n,
    });
  }

  const dpParams: unknown[] = [companyId];
  if (supplier) dpParams.push(supplier);
  const dpApps = await db.query<{
    date: string;
    number: string;
    party: string;
    amount: string;
  }>(
    `SELECT a.date::text AS date, dp.number AS number, pi.supplier_name AS party, a.amount
       FROM down_payment_applications a
       JOIN purchase_invoices pi ON pi.id = a.invoice_id
       JOIN purchase_down_payments dp ON dp.id = a.down_payment_id
      WHERE a.company_id = $1 AND a.kind = 'PURCHASE' AND a.status = 'POSTED' ${
        supplier ? "AND pi.supplier_name = $2" : ""
      }`,
    dpParams,
  );
  for (const r of dpApps.rows) {
    entries.push({
      date: r.date,
      type: "DP_APPLICATION",
      number: r.number,
      party: r.party,
      description: `Aplikasi Uang Muka ${r.number}`,
      debit: dec(r.amount),
      credit: 0n,
    });
  }

  const payments = await db.query<{
    date: string;
    number: string;
    party: string;
    amount: string;
  }>(
    `SELECT pp.date::text AS date, pp.number, pi.supplier_name AS party, pp.amount
       FROM purchase_payments pp
       JOIN purchase_invoices pi ON pi.id = pp.invoice_id
      WHERE pp.company_id = $1 AND pp.status = 'POSTED' ${
        supplier ? "AND pi.supplier_name = $2" : ""
      }`,
    supplier ? [companyId, supplier] : [companyId],
  );
  for (const r of payments.rows) {
    entries.push({
      date: r.date,
      type: "PAYMENT",
      number: r.number,
      party: r.party,
      description: `Pembayaran Pembelian ${r.number}`,
      debit: dec(r.amount),
      credit: 0n,
    });
  }

  sortEntries(entries);

  let opening = 0n;
  let debit = 0n;
  let credit = 0n;
  let balance = 0n;
  const rows: Record<string, string>[] = [];
  for (const e of entries) {
    const net = e.credit - e.debit;
    if (e.date < from) {
      opening += net;
      balance += net;
      continue;
    }
    if (e.date > to) break;
    balance += net;
    debit += e.debit;
    credit += e.credit;
    rows.push({
      date: e.date,
      type: e.type,
      number: e.number,
      party: e.party,
      description: e.description,
      debit: fmt(e.debit),
      credit: fmt(e.credit),
      balance: fmt(balance),
    });
  }

  const byPartyMap = new Map<string, { debit: bigint; credit: bigint; balance: bigint }>();
  for (const e of entries) {
    if (e.date > to) break;
    const p = byPartyMap.get(e.party) ?? { debit: 0n, credit: 0n, balance: 0n };
    p.balance += e.credit - e.debit;
    if (e.date >= from) {
      p.debit += e.debit;
      p.credit += e.credit;
    }
    byPartyMap.set(e.party, p);
  }
  const bySupplier = [...byPartyMap.entries()]
    .map(([party, v]) => ({
      supplier: party,
      debit: fmt(v.debit),
      credit: fmt(v.credit),
      balance: fmt(v.balance),
    }))
    .sort((a, b) => a.supplier.localeCompare(b.supplier));

  return {
    from,
    to,
    supplier: supplier || null,
    openingBalance: fmt(opening),
    rows,
    totals: {
      debit: fmt(debit),
      credit: fmt(credit),
      closingBalance: fmt(balance),
    },
    bySupplier,
  };
}

/** Daftar penerimaan (penjualan) dan pembayaran (pembelian) per periode. */
export async function paymentsReceipts(
  db: Queryable,
  companyId: string,
  fromRaw: string | undefined,
  toRaw: string | undefined,
  typeRaw?: string,
) {
  const { from, to } = requireRange(fromRaw, toRaw);
  const type = kindFilter(typeRaw);
  const rows: Record<string, string>[] = [];
  let receiptsTotal = 0n;
  let paymentsTotal = 0n;

  if (!type || type === "SALES") {
    const q = await db.query<{
      date: string;
      number: string;
      party: string;
      invoice_number: string;
      bank_name: string | null;
      amount: string;
      memo: string | null;
    }>(
      `SELECT sr.date::text AS date, sr.number, si.customer_name AS party,
              si.number AS invoice_number, ba.name AS bank_name, sr.amount, sr.memo
         FROM sales_receipts sr
         JOIN sales_invoices si ON si.id = sr.invoice_id
         LEFT JOIN bank_accounts ba ON ba.id = sr.bank_account_id
        WHERE sr.company_id = $1 AND sr.status = 'POSTED' AND sr.date BETWEEN $2 AND $3`,
      [companyId, from, to],
    );
    for (const r of q.rows) {
      receiptsTotal += dec(r.amount);
      rows.push({
        date: r.date,
        type: "SALES",
        kind: "Penerimaan",
        number: r.number,
        party: r.party,
        invoiceNumber: r.invoice_number,
        bank: r.bank_name ?? "",
        amount: fmt(dec(r.amount)),
        memo: r.memo ?? "",
      });
    }
  }

  if (!type || type === "PURCHASE") {
    const q = await db.query<{
      date: string;
      number: string;
      party: string;
      invoice_number: string;
      bank_name: string | null;
      amount: string;
      memo: string | null;
    }>(
      `SELECT pp.date::text AS date, pp.number, pi.supplier_name AS party,
              pi.number AS invoice_number, ba.name AS bank_name, pp.amount, pp.memo
         FROM purchase_payments pp
         JOIN purchase_invoices pi ON pi.id = pp.invoice_id
         LEFT JOIN bank_accounts ba ON ba.id = pp.bank_account_id
        WHERE pp.company_id = $1 AND pp.status = 'POSTED' AND pp.date BETWEEN $2 AND $3`,
      [companyId, from, to],
    );
    for (const r of q.rows) {
      paymentsTotal += dec(r.amount);
      rows.push({
        date: r.date,
        type: "PURCHASE",
        kind: "Pembayaran",
        number: r.number,
        party: r.party,
        invoiceNumber: r.invoice_number,
        bank: r.bank_name ?? "",
        amount: fmt(dec(r.amount)),
        memo: r.memo ?? "",
      });
    }
  }

  rows.sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      a.type.localeCompare(b.type) ||
      a.number.localeCompare(b.number),
  );

  return {
    from,
    to,
    type: type || null,
    rows,
    totals: {
      receipts: fmt(receiptsTotal),
      payments: fmt(paymentsTotal),
      net: fmt(receiptsTotal - paymentsTotal),
      count: String(rows.length),
    },
  };
}

/** Kartu uang muka (DP) penjualan & pembelian: nilai, terpakai, dikembalikan, sisa. */
export async function downPaymentCard(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  kindRaw?: string,
  partyRaw?: string,
) {
  const kind = kindFilter(kindRaw);
  const party = (partyRaw ?? "").trim();
  const hasRange = Boolean((fromRaw ?? "").trim() || (toRaw ?? "").trim());
  const range = hasRange ? requireRange(fromRaw, toRaw) : null;
  const rows: Record<string, string>[] = [];
  let totalAmount = 0n;
  let totalApplied = 0n;
  let totalRefunded = 0n;

  const addKind = async (k: "SALES" | "PURCHASE") => {
    if (kind && kind !== k) return;
    const table = k === "SALES" ? "sales_down_payments" : "purchase_down_payments";
    const partyCol = k === "SALES" ? "customer_name" : "supplier_name";
    const p: unknown[] = [companyId];
    let where = "";
    if (range) {
      p.push(range.from, range.to);
      where += ` AND d.date BETWEEN $${p.length - 1} AND $${p.length}`;
    }
    if (party) {
      p.push(party);
      where += ` AND d.${partyCol} = $${p.length}`;
    }
    const q = await db.query<{
      date: string;
      number: string;
      party: string;
      amount: string;
      applied: string;
      refunded: string;
    }>(
      `SELECT d.date::text AS date, d.number, d.${partyCol} AS party, d.amount,
              COALESCE((
                SELECT SUM(a.amount) FROM down_payment_applications a
                 WHERE a.company_id = d.company_id AND a.kind = '${k}'
                   AND a.down_payment_id = d.id AND a.status = 'POSTED'
              ),0) AS applied,
              COALESCE((
                SELECT SUM(rf.amount) FROM down_payment_refunds rf
                 WHERE rf.company_id = d.company_id AND rf.kind = '${k}'
                   AND rf.down_payment_id = d.id AND rf.status = 'POSTED'
              ),0) AS refunded
         FROM ${table} d
        WHERE d.company_id = $1 AND d.status = 'POSTED' ${where}
        ORDER BY d.date, d.number`,
      p,
    );
    for (const r of q.rows) {
      const amount = dec(r.amount);
      const applied = dec(r.applied);
      const refunded = dec(r.refunded);
      const remaining = amount - applied - refunded;
      totalAmount += amount;
      totalApplied += applied;
      totalRefunded += refunded;
      rows.push({
        kind: k,
        number: r.number,
        date: r.date,
        party: r.party,
        amount: fmt(amount),
        applied: fmt(applied),
        refunded: fmt(refunded),
        remaining: fmt(remaining),
        status: remaining > 0n ? "AVAILABLE" : "USED",
      });
    }
  };

  await addKind("SALES");
  await addKind("PURCHASE");
  rows.sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number));

  // Detail pemakaian DP (aplikasi ke faktur + refund ke bank)
  const applications: Record<string, string>[] = [];
  const refunds: Record<string, string>[] = [];
  for (const k of ["SALES", "PURCHASE"] as const) {
    if (kind && kind !== k) continue;
    const dpTable = k === "SALES" ? "sales_down_payments" : "purchase_down_payments";
    const invTable = k === "SALES" ? "sales_invoices" : "purchase_invoices";
    const partyCol = k === "SALES" ? "customer_name" : "supplier_name";
    const apParams: unknown[] = [companyId];
    let apWhere = "";
    if (range) {
      apParams.push(range.from, range.to);
      apWhere += ` AND a.date BETWEEN $${apParams.length - 1} AND $${apParams.length}`;
    }
    if (party) {
      apParams.push(party);
      apWhere += ` AND dp.${partyCol} = $${apParams.length}`;
    }
    const ap = await db.query<{
      date: string;
      down_payment_number: string;
      invoice_number: string;
      amount: string;
    }>(
      `SELECT a.date::text AS date, dp.number AS down_payment_number,
              inv.number AS invoice_number, a.amount
         FROM down_payment_applications a
         JOIN ${dpTable} dp ON dp.id = a.down_payment_id
         JOIN ${invTable} inv ON inv.id = a.invoice_id
        WHERE a.company_id = $1 AND a.kind = '${k}' AND a.status = 'POSTED'${apWhere}`,
      apParams,
    );
    for (const r of ap.rows) {
      applications.push({
        kind: k,
        date: r.date,
        downPaymentNumber: r.down_payment_number,
        invoiceNumber: r.invoice_number,
        amount: fmt(dec(r.amount)),
      });
    }
    const rfParams: unknown[] = [companyId];
    let rfWhere = "";
    if (range) {
      rfParams.push(range.from, range.to);
      rfWhere += ` AND rf.date BETWEEN $${rfParams.length - 1} AND $${rfParams.length}`;
    }
    if (party) {
      rfParams.push(party);
      rfWhere += ` AND dp.${partyCol} = $${rfParams.length}`;
    }
    const rf = await db.query<{
      date: string;
      down_payment_number: string;
      number: string;
      amount: string;
    }>(
      `SELECT rf.date::text AS date, dp.number AS down_payment_number, rf.number, rf.amount
         FROM down_payment_refunds rf
         JOIN ${dpTable} dp ON dp.id = rf.down_payment_id
        WHERE rf.company_id = $1 AND rf.kind = '${k}' AND rf.status = 'POSTED'${rfWhere}`,
      rfParams,
    );
    for (const r of rf.rows) {
      refunds.push({
        kind: k,
        date: r.date,
        downPaymentNumber: r.down_payment_number,
        number: r.number,
        amount: fmt(dec(r.amount)),
      });
    }
  }

  return {
    from: range?.from ?? null,
    to: range?.to ?? null,
    kind: kind || null,
    party: party || null,
    rows,
    applications,
    refunds,
    totals: {
      amount: fmt(totalAmount),
      applied: fmt(totalApplied),
      refunded: fmt(totalRefunded),
      remaining: fmt(totalAmount - totalApplied - totalRefunded),
      count: String(rows.length),
    },
  };
}

/** Rekap barang yang diretur (penjualan & pembelian) per periode. */
export async function returnsByItem(
  db: Queryable,
  companyId: string,
  fromRaw: string | undefined,
  toRaw: string | undefined,
  typeRaw?: string,
) {
  const { from, to } = requireRange(fromRaw, toRaw);
  const type = kindFilter(typeRaw);
  const agg = new Map<string, { kind: string; description: string; returns: number; qty: bigint; amount: bigint }>();

  if (!type || type === "SALES") {
    const q = await db.query<{
      description: string;
      qty: string;
      amount: string;
      returns: string;
    }>(
      `SELECT l.description, SUM(l.qty) AS qty, SUM(l.amount) AS amount,
              COUNT(DISTINCT r.id) AS returns
         FROM sales_return_lines l
         JOIN sales_returns r ON r.id = l.return_id
        WHERE l.company_id = $1 AND r.status = 'POSTED' AND r.date BETWEEN $2 AND $3
        GROUP BY l.description`,
      [companyId, from, to],
    );
    for (const r of q.rows) {
      agg.set(`SALES\u0000${r.description}`, {
        kind: "SALES",
        description: r.description,
        returns: Number(r.returns),
        qty: dec(r.qty),
        amount: dec(r.amount),
      });
    }
  }

  if (!type || type === "PURCHASE") {
    const q = await db.query<{
      description: string;
      qty: string;
      amount: string;
      returns: string;
    }>(
      `SELECT l.description, SUM(l.qty) AS qty, SUM(l.amount) AS amount,
              COUNT(DISTINCT r.id) AS returns
         FROM purchase_return_lines l
         JOIN purchase_returns r ON r.id = l.return_id
        WHERE l.company_id = $1 AND r.status = 'POSTED' AND r.date BETWEEN $2 AND $3
        GROUP BY l.description`,
      [companyId, from, to],
    );
    for (const r of q.rows) {
      agg.set(`PURCHASE\u0000${r.description}`, {
        kind: "PURCHASE",
        description: r.description,
        returns: Number(r.returns),
        qty: dec(r.qty),
        amount: dec(r.amount),
      });
    }
  }

  let qty = 0n;
  let amount = 0n;
  let returns = 0;
  const rows = [...agg.values()]
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.description.localeCompare(b.description))
    .map((r) => {
      qty += r.qty;
      amount += r.amount;
      returns += r.returns;
      return {
        kind: r.kind,
        description: r.description,
        returns: String(r.returns),
        qty: fmt(r.qty),
        amount: fmt(r.amount),
      };
    });

  return {
    from,
    to,
    type: type || null,
    rows,
    totals: {
      qty: fmt(qty),
      amount: fmt(amount),
      returns: String(returns),
    },
  };
}

/** Laporan Laba Ditahan per tanggal: saldo akun 3200 + laba/rugi belum ditutup. */
export async function retainedEarnings(
  db: Queryable,
  companyId: string,
  asOfRaw: string | undefined,
) {
  const asOf = requireDate(asOfRaw, "asOf");
  const q = await db.query<{ retained: string; unclosed: string }>(
    `SELECT
       COALESCE(SUM(CASE WHEN a.code = '3200' OR (a.type = 'EQUITY' AND a.name ILIKE 'Laba Ditahan')
                          THEN jl.credit - jl.debit ELSE 0 END),0) AS retained,
       COALESCE(SUM(CASE WHEN a.type IN ('REVENUE','EXPENSE')
                          THEN jl.credit - jl.debit ELSE 0 END),0) AS unclosed
     FROM journal_lines jl
     JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
     JOIN accounts a ON a.id = jl.account_id
    WHERE jl.company_id = $1 AND j.date <= $2`,
    [companyId, asOf],
  );
  const retained = dec(q.rows[0]?.retained ?? "0");
  const unclosed = dec(q.rows[0]?.unclosed ?? "0");
  const total = retained + unclosed;
  return {
    asOf,
    rows: [
      {
        component: "retainedEarnings",
        label: "Saldo Akun Laba Ditahan (3200)",
        amount: fmt(retained),
      },
      {
        component: "unclosedNetIncome",
        label: "Laba (Rugi) Bersih Belum Ditutup",
        amount: fmt(unclosed),
      },
      { component: "total", label: "Total Laba Ditahan", amount: fmt(total) },
    ],
    retainedEarnings: fmt(retained),
    unclosedNetIncome: fmt(unclosed),
    total: fmt(total),
    totals: {
      retainedEarnings: fmt(retained),
      unclosedNetIncome: fmt(unclosed),
      total: fmt(total),
    },
  };
}

/** Laporan Perubahan Ekuitas per periode (akun ekuitas + laba/rugi berjalan). */
export async function equityChanges(
  db: Queryable,
  companyId: string,
  fromRaw: string | undefined,
  toRaw: string | undefined,
) {
  const { from, to } = requireRange(fromRaw, toRaw);

  const eq = await db.query<{
    code: string;
    name: string;
    opening: string;
    additions: string;
    deductions: string;
  }>(
    `SELECT a.code, a.name,
            COALESCE(SUM(CASE WHEN j.id IS NOT NULL AND j.date < $2
                               THEN jl.credit - jl.debit ELSE 0 END),0) AS opening,
            COALESCE(SUM(CASE WHEN j.id IS NOT NULL AND j.date >= $2 AND j.date <= $3
                               THEN jl.credit ELSE 0 END),0) AS additions,
            COALESCE(SUM(CASE WHEN j.id IS NOT NULL AND j.date >= $2 AND j.date <= $3
                               THEN jl.debit ELSE 0 END),0) AS deductions
       FROM accounts a
       LEFT JOIN journal_lines jl ON jl.account_id = a.id AND jl.company_id = $1
       LEFT JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
      WHERE a.company_id = $1 AND a.type = 'EQUITY'
      GROUP BY a.id, a.code, a.name
      ORDER BY a.code`,
    [companyId, from, to],
  );

  const earn = await db.query<{ opening: string; period_net: string }>(
    `SELECT
       COALESCE(SUM(CASE WHEN j.date < $2 THEN jl.credit - jl.debit ELSE 0 END),0) AS opening,
       COALESCE(SUM(CASE WHEN j.date >= $2 AND j.date <= $3
                          THEN jl.credit - jl.debit ELSE 0 END),0) AS period_net
     FROM journal_lines jl
     JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
     JOIN accounts a ON a.id = jl.account_id
    WHERE jl.company_id = $1 AND a.type IN ('REVENUE','EXPENSE')`,
    [companyId, from, to],
  );
  const earnOpening = dec(earn.rows[0]?.opening ?? "0");
  const periodNet = dec(earn.rows[0]?.period_net ?? "0");

  let totalOpening = earnOpening;
  let totalAdditions = periodNet > 0n ? periodNet : 0n;
  let totalDeductions = periodNet < 0n ? -periodNet : 0n;
  const rows: Record<string, string>[] = [];
  for (const r of eq.rows) {
    const opening = dec(r.opening);
    const additions = dec(r.additions);
    const deductions = dec(r.deductions);
    totalOpening += opening;
    totalAdditions += additions;
    totalDeductions += deductions;
    rows.push({
      code: r.code,
      name: r.name,
      opening: fmt(opening),
      additions: fmt(additions),
      deductions: fmt(deductions),
      closing: fmt(opening + additions - deductions),
    });
  }
  rows.push({
    code: "",
    name: "Laba (Rugi) Berjalan",
    opening: fmt(earnOpening),
    additions: fmt(periodNet > 0n ? periodNet : 0n),
    deductions: fmt(periodNet < 0n ? -periodNet : 0n),
    closing: fmt(earnOpening + periodNet),
  });

  return {
    from,
    to,
    rows,
    totals: {
      opening: fmt(totalOpening),
      additions: fmt(totalAdditions),
      deductions: fmt(totalDeductions),
      closing: fmt(totalOpening + totalAdditions - totalDeductions),
      netIncome: fmt(periodNet),
    },
  };
}

/** Arus kas per kolom periode (bulan/kuartal/tahun). */
export async function cashFlowMulti(
  db: Queryable,
  companyId: string,
  fromRaw: string | undefined,
  toRaw: string | undefined,
  granularityRaw?: string,
) {
  const { from, to } = requireRange(fromRaw, toRaw);
  const granularity = requireGranularity(granularityRaw);
  const columns = buildPeriodColumns(from, to, granularity);

  const rows: Record<string, string>[] = [];
  let operatingIn = 0n;
  let operatingOut = 0n;
  let operatingNet = 0n;
  let investingIn = 0n;
  let investingOut = 0n;
  let investingNet = 0n;
  let financingIn = 0n;
  let financingOut = 0n;
  let financingNet = 0n;
  let netChange = 0n;
  let opening = "0.0000";
  let closing = "0.0000";

  for (let i = 0; i < columns.length; i++) {
    const col = columns[i];
    const cf = await cashFlow(db, companyId, col.from, col.to);
    if (i === 0) opening = cf.opening;
    closing = cf.closing;
    operatingIn += dec(cf.operating.in);
    operatingOut += dec(cf.operating.out);
    operatingNet += dec(cf.operating.net);
    investingIn += dec(cf.investing.in);
    investingOut += dec(cf.investing.out);
    investingNet += dec(cf.investing.net);
    financingIn += dec(cf.financing.in);
    financingOut += dec(cf.financing.out);
    financingNet += dec(cf.financing.net);
    netChange += dec(cf.net_change);
    rows.push({
      period: col.label,
      from: col.from,
      to: col.to,
      opening: cf.opening,
      operatingIn: cf.operating.in,
      operatingOut: cf.operating.out,
      operatingNet: cf.operating.net,
      investingIn: cf.investing.in,
      investingOut: cf.investing.out,
      investingNet: cf.investing.net,
      financingIn: cf.financing.in,
      financingOut: cf.financing.out,
      financingNet: cf.financing.net,
      netChange: cf.net_change,
      closing: cf.closing,
    });
  }

  return {
    from,
    to,
    granularity,
    columns: columns.map((c) => ({ key: c.key, label: c.label, from: c.from, to: c.to })),
    rows,
    totals: {
      opening,
      operatingIn: fmt(operatingIn),
      operatingOut: fmt(operatingOut),
      operatingNet: fmt(operatingNet),
      investingIn: fmt(investingIn),
      investingOut: fmt(investingOut),
      investingNet: fmt(investingNet),
      financingIn: fmt(financingIn),
      financingOut: fmt(financingOut),
      financingNet: fmt(financingNet),
      netChange: fmt(netChange),
      closing,
    },
  };
}

/** Perbandingan Laba Rugi dua periode (default: periode sebelumnya dengan panjang sama). */
export async function periodComparison(
  db: Queryable,
  companyId: string,
  fromRaw: string | undefined,
  toRaw: string | undefined,
  compareFromRaw?: string,
  compareToRaw?: string,
) {
  const currentRange = requireRange(fromRaw, toRaw);
  let compareFrom: string;
  let compareTo: string;
  if ((compareFromRaw ?? "").trim() || (compareToRaw ?? "").trim()) {
    const r = requireRange(compareFromRaw, compareToRaw);
    compareFrom = r.from;
    compareTo = r.to;
  } else {
    const span = Math.round(
      (Date.parse(`${currentRange.to}T00:00:00Z`) - Date.parse(`${currentRange.from}T00:00:00Z`)) /
        86400000,
    );
    compareTo = addDays(currentRange.from, -1);
    compareFrom = addDays(compareTo, -span);
  }

  const cur = await incomeStatement(db, companyId, currentRange.from, currentRange.to);
  const prev = await incomeStatement(db, companyId, compareFrom, compareTo);

  type Line = { accountId: string; code: string; name: string; balance: string };
  const map = new Map<
    string,
    { type: string; code: string; name: string; current: bigint; previous: bigint }
  >();
  const collect = (type: string, lines: Line[], key: "current" | "previous") => {
    for (const l of lines) {
      const v = type === "REVENUE" ? -dec(l.balance) : dec(l.balance);
      const entry =
        map.get(l.accountId) ??
        { type, code: l.code, name: l.name, current: 0n, previous: 0n };
      entry[key] = v;
      map.set(l.accountId, entry);
    }
  };
  collect("REVENUE", cur.lines.REVENUE, "current");
  collect("EXPENSE", cur.lines.EXPENSE, "current");
  collect("REVENUE", prev.lines.REVENUE, "previous");
  collect("EXPENSE", prev.lines.EXPENSE, "previous");

  const rows = [...map.values()]
    .filter((e) => e.current !== 0n || e.previous !== 0n)
    .sort((a, b) => a.type.localeCompare(b.type) * -1 || a.code.localeCompare(b.code))
    .map((e) => {
      const change = e.current - e.previous;
      return {
        type: e.type,
        code: e.code,
        name: e.name,
        current: fmt(e.current),
        previous: fmt(e.previous),
        change: fmt(change),
        changePct: pct2(change, e.previous) ?? "",
      };
    });

  const curRev = dec(cur.revenue);
  const prevRev = dec(prev.revenue);
  const curExp = dec(cur.expense);
  const prevExp = dec(prev.expense);
  const curNet = dec(cur.netIncome);
  const prevNet = dec(prev.netIncome);

  return {
    from: currentRange.from,
    to: currentRange.to,
    compareFrom,
    compareTo,
    rows,
    totals: {
      currentRevenue: cur.revenue,
      previousRevenue: prev.revenue,
      revenueChange: fmt(curRev - prevRev),
      revenueChangePct: pct2(curRev - prevRev, prevRev) ?? "",
      currentExpense: cur.expense,
      previousExpense: prev.expense,
      expenseChange: fmt(curExp - prevExp),
      expenseChangePct: pct2(curExp - prevExp, prevExp) ?? "",
      currentNetIncome: cur.netIncome,
      previousNetIncome: prev.netIncome,
      netIncomeChange: fmt(curNet - prevNet),
      netIncomeChangePct: pct2(curNet - prevNet, prevNet) ?? "",
    },
  };
}

/**
 * F43: Histori Bank / Buku Bank — daftar mutasi per rekening bank (dari jurnal POSTED)
 * dengan saldo awal, saldo berjalan, dan rekap per rekening.
 * Default: from = 1970-01-01, to = hari ini (UTC).
 */
export async function bankHistory(
  db: Queryable,
  companyId: string,
  bankAccountIdRaw?: string,
  fromRaw?: string,
  toRaw?: string,
) {
  const today = new Date().toISOString().slice(0, 10);
  const from = fromRaw ? requireDate(fromRaw, "from") : "1970-01-01";
  const to = toRaw ? requireDate(toRaw, "to") : today;
  if (from > to) throw new LedgerError("from must be before or equal to to", 400);

  const bankAccountId = (bankAccountIdRaw ?? "").trim();
  const banksRes = await db.query<{
    id: string;
    name: string;
    account_id: string;
    code: string;
    aname: string;
  }>(
    `SELECT ba.id, ba.name, ba.account_id, a.code, a.name AS aname
       FROM bank_accounts ba JOIN accounts a ON a.id = ba.account_id
      WHERE ba.company_id = $1 ORDER BY a.code, ba.name`,
    [companyId],
  );
  const banks = bankAccountId
    ? banksRes.rows.filter((b) => b.id === bankAccountId)
    : banksRes.rows;
  if (bankAccountId && !banks.length) throw new LedgerError("Bank account not found", 404);

  const accountIds = [...new Set(banks.map((b) => b.account_id))];

  interface EntryRow {
    line_id: string;
    journal_id: string;
    number: string;
    date: string;
    source: string;
    memo: string;
    account_id: string;
    debit: string;
    credit: string;
  }
  interface CounterRow {
    journal_id: string;
    code: string;
    name: string;
  }

  let openingByAccount = new Map<string, bigint>();
  let lines: EntryRow[] = [];
  let counterparts = new Map<string, string[]>();
  if (accountIds.length) {
    const op = await db.query<{ account_id: string; d: string; c: string }>(
      `SELECT jl.account_id, COALESCE(SUM(jl.debit),0) AS d, COALESCE(SUM(jl.credit),0) AS c
         FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
        WHERE jl.company_id = $1 AND jl.account_id = ANY($2::uuid[]) AND j.date < $3
        GROUP BY jl.account_id`,
      [companyId, accountIds, from],
    );
    openingByAccount = new Map(op.rows.map((r) => [r.account_id, dec(r.d) - dec(r.c)]));

    const ln = await db.query<EntryRow>(
      `SELECT jl.id AS line_id, j.id AS journal_id, j.number, j.date::text AS date,
              j.source, j.memo, jl.account_id, jl.debit, jl.credit
         FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id
        WHERE jl.company_id = $1 AND j.status = 'POSTED' AND jl.account_id = ANY($2::uuid[])
          AND j.date >= $3 AND j.date <= $4
        ORDER BY j.date, j.number, jl.id`,
      [companyId, accountIds, from, to],
    );
    lines = ln.rows;
    if (lines.length) {
      const jids = [...new Set(lines.map((l) => l.journal_id))];
      const cp = await db.query<CounterRow>(
        `SELECT DISTINCT jl.journal_id, a.code, a.name
           FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
          WHERE jl.journal_id = ANY($1::uuid[]) AND NOT (jl.account_id = ANY($2::uuid[]))
          ORDER BY jl.journal_id, a.code`,
        [jids, accountIds],
      );
      counterparts = new Map();
      for (const c of cp.rows) {
        const list = counterparts.get(c.journal_id) ?? [];
        list.push(`${c.code} ${c.name}`);
        counterparts.set(c.journal_id, list);
      }
    }
  }

  const entries: {
    bankAccountId: string;
    bankName: string;
    accountCode: string;
    date: string;
    journalNumber: string;
    source: string;
    memo: string;
    description: string;
    debit: string;
    credit: string;
    balance: string;
  }[] = [];
  const accounts: {
    bankAccountId: string;
    name: string;
    accountCode: string;
    accountName: string;
    opening: string;
    in: string;
    out: string;
    net: string;
    closing: string;
    entryCount: number;
  }[] = [];

  for (const b of banks) {
    const opening = openingByAccount.get(b.account_id) ?? 0n;
    let bal = opening;
    let totalIn = 0n;
    let totalOut = 0n;
    let count = 0;
    // ponytail: rekening berbagi satu akun GL → tiap rekening menampilkan mutasi akun tsb; pisah akun bila perlu mutasi terpisah
    const bankLines = lines.filter((l) => l.account_id === b.account_id);
    for (const l of bankLines) {
      const d = dec(l.debit);
      const c = dec(l.credit);
      bal += d - c;
      totalIn += d;
      totalOut += c;
      count += 1;
      entries.push({
        bankAccountId: b.id,
        bankName: b.name,
        accountCode: b.code,
        date: l.date,
        journalNumber: l.number,
        source: l.source,
        memo: l.memo,
        description: (counterparts.get(l.journal_id) ?? []).join(", "),
        debit: fmt(d),
        credit: fmt(c),
        balance: fmt(bal),
      });
    }
    accounts.push({
      bankAccountId: b.id,
      name: b.name,
      accountCode: b.code,
      accountName: b.aname,
      opening: fmt(opening),
      in: fmt(totalIn),
      out: fmt(totalOut),
      net: fmt(totalIn - totalOut),
      closing: fmt(bal),
      entryCount: count,
    });
  }

  let totOpening = 0n;
  let totIn = 0n;
  let totOut = 0n;
  for (const b of banks) {
    const opening = openingByAccount.get(b.account_id) ?? 0n;
    totOpening += opening;
    for (const l of lines.filter((x) => x.account_id === b.account_id)) {
      totIn += dec(l.debit);
      totOut += dec(l.credit);
    }
  }
  return {
    from,
    to,
    bankAccountId: bankAccountId || null,
    opening: fmt(totOpening),
    in: fmt(totIn),
    out: fmt(totOut),
    net: fmt(totIn - totOut),
    closing: fmt(totOpening + totIn - totOut),
    accounts,
    entries,
  };
}

export async function accountLedger(
  db: Queryable,
  companyId: string,
  accountId: string | undefined,
  from?: string,
  to?: string,
) {
  if (!accountId) throw new LedgerError("accountId required", 400);
  const acc = await db.query<{ id: string; code: string; name: string; type: string; normal: string }>(
    `SELECT id, code, name, type, normal FROM accounts WHERE id = $1 AND company_id = $2`,
    [accountId, companyId],
  );
  const account = acc.rows[0];
  if (!account) throw new LedgerError("Account not found", 404);
  const dateFrom = from ?? "0001-01-01";
  const dateTo = to ?? "9999-12-31";

  const opening = await db.query<{ debit: string; credit: string }>(
    `SELECT COALESCE(SUM(jl.debit),0) AS debit, COALESCE(SUM(jl.credit),0) AS credit
       FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
      WHERE jl.company_id = $1 AND jl.account_id = $2 AND j.date < $3`,
    [companyId, accountId, dateFrom],
  );
  const openingBalance = dec(opening.rows[0].debit) - dec(opening.rows[0].credit);

  const rows = await db.query<{ id: string; date: string | Date; number: string; memo: string; debit: string; credit: string }>(
    `SELECT j.id, j.date, j.number, j.memo, jl.debit, jl.credit
       FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
      WHERE jl.company_id = $1 AND jl.account_id = $2 AND j.date >= $3 AND j.date <= $4
      ORDER BY j.date, j.number, jl.id`,
    [companyId, accountId, dateFrom, dateTo],
  );

  let running = openingBalance;
  const lines = rows.rows.map((r) => {
    const d = dec(r.debit);
    const c = dec(r.credit);
    running += d - c;
    return {
      journalId: r.id,
      date: r.date instanceof Date ? r.date.toISOString().slice(0, 10) : String(r.date).slice(0, 10),
      number: r.number,
      memo: r.memo,
      debit: fmt(d),
      credit: fmt(c),
      balance: fmt(running),
    };
  });

  return {
    account: { id: account.id, code: account.code, name: account.name, type: account.type, normalBalance: account.normal },
    from: dateFrom,
    to: dateTo,
    openingBalance: fmt(openingBalance),
    lines,
    closingBalance: fmt(running),
  };
}

// -------------------------------------------------- F74: laporan keuangan lanjutan
// Neraca skontro, rasio keuangan, proyeksi kas, fokus keuangan, laba/rugi vs anggaran, grafik keuangan.

const MONTHS_ID = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function requireMonthPeriod(v: string | undefined | null): string {
  if (!v) throw new LedgerError("period required (YYYY-MM)", 400);
  if (!/^\d{4}-\d{2}$/.test(v)) throw new LedgerError("Invalid period (YYYY-MM)", 400);
  const m = Number(v.slice(5, 7));
  if (m < 1 || m > 12) throw new LedgerError("Invalid period (YYYY-MM)", 400);
  return v;
}

function monthRangeOf(period: string): { from: string; to: string } {
  const [y, m] = period.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return {
    from: `${y}-${String(m).padStart(2, "0")}-01`,
    to: `${y}-${String(m).padStart(2, "0")}-${String(last).padStart(2, "0")}`,
  };
}

function addMonthKey(period: string, offset: number): string {
  const [y, m] = period.split("-").map(Number);
  const total = y * 12 + (m - 1) + offset;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, "0")}`;
}

function monthLabel(key: string): string {
  const [y, m] = key.split("-").map(Number);
  return `${MONTHS_ID[m - 1]} ${y}`;
}

function ratioValue(num: bigint, den: bigint): string | null {
  if (den === 0n) return null;
  return fmt((num * 10000n) / den);
}

type RatioSnapshot = {
  currentAssets: bigint;
  currentLiabilities: bigint;
  inventory: bigint;
  cash: bigint;
  receivables: bigint;
  payables: bigint;
  totalAssets: bigint;
  totalLiabilities: bigint;
  totalEquity: bigint;
  revenue: bigint;
  expense: bigint;
  netIncome: bigint;
  currentRatio: string | null;
  quickRatio: string | null;
  cashRatio: string | null;
  debtToAssetPct: string | null;
  debtToEquityPct: string | null;
  receivableTurnover: string | null;
  inventoryTurnover: string | null;
  assetTurnover: string | null;
  grossMarginPct: string | null;
  netMarginPct: string | null;
  roaPct: string | null;
  roePct: string | null;
};

function buildRatioSnapshot(
  bs: Awaited<ReturnType<typeof balanceSheet>>,
  pl: Awaited<ReturnType<typeof incomeStatement>>,
): RatioSnapshot {
  let currentAssets = 0n;
  let inventory = 0n;
  let cash = 0n;
  let receivables = 0n;
  for (const l of bs.lines.ASSET) {
    const bal = dec(l.balance);
    const nm = l.name.toLowerCase();
    const codeNum = Number(l.code);
    if (!Number.isNaN(codeNum) && codeNum < 1500) currentAssets += bal;
    if (l.code.startsWith("13") || nm.includes("persediaan")) inventory += bal;
    if (nm.includes("kas") || nm.includes("bank")) cash += bal;
    if (nm.includes("piutang")) receivables += bal;
  }
  let currentLiabilities = 0n;
  let payables = 0n;
  for (const l of bs.lines.LIABILITY) {
    const bal = -dec(l.balance);
    if (l.code.startsWith("21") || l.code.startsWith("22")) currentLiabilities += bal;
    if (l.code === "2100" || l.name.toLowerCase().includes("utang usaha")) payables += bal;
  }
  const totalAssets = dec(bs.assets);
  const totalLiabilities = dec(bs.liabilities);
  const totalEquity = dec(bs.equity) + dec(bs.retainedEarnings);
  const revenue = dec(pl.revenue);
  const expense = dec(pl.expense);
  const netIncome = dec(pl.netIncome);
  const cogs = pl.lines.EXPENSE
    .filter((l) => l.code.startsWith("51") || l.name.toLowerCase().includes("harga pokok"))
    .reduce((acc, l) => acc + dec(l.balance), 0n);
  const grossProfit = revenue - cogs;
  return {
    currentAssets,
    currentLiabilities,
    inventory,
    cash,
    receivables,
    payables,
    totalAssets,
    totalLiabilities,
    totalEquity,
    revenue,
    expense,
    netIncome,
    currentRatio: ratioValue(currentAssets, currentLiabilities),
    quickRatio: ratioValue(currentAssets - inventory, currentLiabilities),
    cashRatio: ratioValue(cash, currentLiabilities),
    debtToAssetPct: pct2(totalLiabilities, totalAssets),
    debtToEquityPct: pct2(totalLiabilities, totalEquity),
    receivableTurnover: ratioValue(revenue, receivables),
    inventoryTurnover: ratioValue(cogs, inventory),
    assetTurnover: ratioValue(revenue, totalAssets),
    grossMarginPct: pct2(grossProfit, revenue),
    netMarginPct: pct2(netIncome, revenue),
    roaPct: pct2(netIncome, totalAssets),
    roePct: pct2(netIncome, totalEquity),
  };
}

async function cashBalanceAt(db: Queryable, companyId: string, asOf: string): Promise<bigint> {
  const r = await db.query<{ balance: string }>(
    `SELECT COALESCE(SUM(x.bal),0) AS balance FROM (
       SELECT COALESCE((SELECT SUM(jl.debit) - SUM(jl.credit)
                          FROM journal_lines jl
                          JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
                         WHERE jl.company_id = ba.company_id AND jl.account_id = ba.account_id
                           AND j.date <= $2),0) AS bal
         FROM bank_accounts ba WHERE ba.company_id = $1) x`,
    [companyId, asOf],
  );
  return dec(r.rows[0]?.balance ?? "0");
}

export async function balanceSheetSkontro(db: Queryable, companyId: string, asOfRaw?: string) {
  const bs = await balanceSheet(db, companyId, asOfRaw);
  const assets = bs.lines.ASSET.map((l) => ({ code: l.code, name: l.name, balance: l.balance }));
  const liabilitiesEquity: { group: string; code: string; name: string; balance: string }[] = [];
  for (const l of bs.lines.LIABILITY) {
    liabilitiesEquity.push({ group: "LIABILITY", code: l.code, name: l.name, balance: fmt(-dec(l.balance)) });
  }
  for (const l of bs.lines.EQUITY) {
    liabilitiesEquity.push({ group: "EQUITY", code: l.code, name: l.name, balance: fmt(-dec(l.balance)) });
  }
  liabilitiesEquity.push({
    group: "RETAINED_EARNINGS",
    code: "",
    name: "Laba (Rugi) Berjalan",
    balance: bs.retainedEarnings,
  });
  return {
    asOf: bs.asOf,
    assets,
    liabilitiesEquity,
    totals: { assets: bs.assets, liabilitiesEquity: bs.totalLiabilitiesEquity },
    balanced: bs.balanced,
  };
}

export async function balanceSheetSkontroCsv(db: Queryable, companyId: string, asOfRaw?: string) {
  const rep = await balanceSheetSkontro(db, companyId, asOfRaw);
  const rows: string[][] = [];
  for (const a of rep.assets) rows.push(["ASET", "ASSET", a.code, a.name, a.balance]);
  rows.push(["ASET", "", "", "TOTAL ASET", rep.totals.assets]);
  for (const l of rep.liabilitiesEquity) {
    const group = l.group === "LIABILITY" ? "LIABILITAS" : l.group === "EQUITY" ? "EKUITAS" : "LABA BERJALAN";
    rows.push(["PASIVA", group, l.code, l.name, l.balance]);
  }
  rows.push(["PASIVA", "", "", "TOTAL LIABILITAS & EKUITAS", rep.totals.liabilitiesEquity]);
  const tag = (rep.asOf ?? "all").replace(/-/g, "");
  return {
    filename: `balance-sheet-skontro-${tag}.csv`,
    header: ["Sisi", "Kelompok", "Kode Akun", "Nama Akun", "Saldo"],
    rows,
  };
}

export async function financialRatios(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  granularityRaw?: string,
) {
  const { from, to } = requireRange(fromRaw, toRaw);
  const granularity = requireGranularity(granularityRaw);
  const columns = buildPeriodColumns(from, to, granularity);
  const rows: Record<string, string | null>[] = [];
  for (const col of columns) {
    const bs = await balanceSheet(db, companyId, col.to);
    const pl = await incomeStatement(db, companyId, col.from, col.to);
    const s = buildRatioSnapshot(bs, pl);
    rows.push({
      period: col.key,
      label: col.label,
      from: col.from,
      to: col.to,
      currentRatio: s.currentRatio,
      quickRatio: s.quickRatio,
      cashRatio: s.cashRatio,
      debtToAssetPct: s.debtToAssetPct,
      debtToEquityPct: s.debtToEquityPct,
      receivableTurnover: s.receivableTurnover,
      inventoryTurnover: s.inventoryTurnover,
      assetTurnover: s.assetTurnover,
      grossMarginPct: s.grossMarginPct,
      netMarginPct: s.netMarginPct,
      roaPct: s.roaPct,
      roePct: s.roePct,
      totalAssets: fmt(s.totalAssets),
      totalLiabilities: fmt(s.totalLiabilities),
      totalEquity: fmt(s.totalEquity),
      currentAssets: fmt(s.currentAssets),
      currentLiabilities: fmt(s.currentLiabilities),
      inventory: fmt(s.inventory),
      revenue: fmt(s.revenue),
      netIncome: fmt(s.netIncome),
    });
  }
  return {
    from,
    to,
    granularity,
    columns: columns.map((c) => ({ key: c.key, label: c.label, from: c.from, to: c.to })),
    rows,
  };
}

export async function financialRatiosCsv(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  granularityRaw?: string,
) {
  const rep = await financialRatios(db, companyId, fromRaw, toRaw, granularityRaw);
  return {
    filename: `financial-ratios-${rep.from}-${rep.to}.csv`,
    header: [
      "Periode", "Dari", "Sampai", "Rasio Lancar", "Rasio Cepat", "Rasio Kas",
      "Utang/Aset (%)", "Utang/Ekuitas (%)", "Perputaran Piutang", "Perputaran Persediaan",
      "Perputaran Aset", "Margin Kotor (%)", "Margin Bersih (%)", "ROA (%)", "ROE (%)",
    ],
    rows: rep.rows.map((r) => [
      r.label ?? "", r.from ?? "", r.to ?? "", r.currentRatio ?? "", r.quickRatio ?? "", r.cashRatio ?? "",
      r.debtToAssetPct ?? "", r.debtToEquityPct ?? "", r.receivableTurnover ?? "", r.inventoryTurnover ?? "",
      r.assetTurnover ?? "", r.grossMarginPct ?? "", r.netMarginPct ?? "", r.roaPct ?? "", r.roePct ?? "",
    ]),
  };
}

export async function cashProjection(
  db: Queryable,
  companyId: string,
  asOfRaw?: string,
  monthsRaw?: string,
) {
  const asOf = requireDate(asOfRaw, "asOf");
  const mRaw = monthsRaw === undefined || monthsRaw === "" ? "3" : monthsRaw;
  if (!/^\d+$/.test(mRaw)) throw new LedgerError("Invalid months", 400);
  const months = Number(mRaw);
  if (months < 1 || months > 12) throw new LedgerError("Invalid months (1-12)", 400);
  const firstMonth = asOf.slice(0, 7);
  const keys = Array.from({ length: months }, (_, i) => addMonthKey(firstMonth, i));
  const ar = await agingReceivable(db, companyId, asOf);
  const ap = await agingPayable(db, companyId, asOf);
  const arIn = new Map<string, bigint>();
  const apOut = new Map<string, bigint>();
  const arCount = new Map<string, number>();
  const apCount = new Map<string, number>();
  let beyondAr = 0n;
  let beyondAp = 0n;
  const bucketOf = (due: string): string | null => {
    const k = due.slice(0, 7);
    if (k <= firstMonth) return keys[0];
    return keys.includes(k) ? k : null;
  };
  for (const r of ar.rows) {
    const k = bucketOf(r.due_date);
    if (!k) {
      beyondAr += dec(r.outstanding);
      continue;
    }
    arIn.set(k, (arIn.get(k) ?? 0n) + dec(r.outstanding));
    arCount.set(k, (arCount.get(k) ?? 0) + 1);
  }
  for (const r of ap.rows) {
    const k = bucketOf(r.due_date);
    if (!k) {
      beyondAp += dec(r.outstanding);
      continue;
    }
    apOut.set(k, (apOut.get(k) ?? 0n) + dec(r.outstanding));
    apCount.set(k, (apCount.get(k) ?? 0) + 1);
  }
  const opening = await cashBalanceAt(db, companyId, asOf);
  let running = opening;
  let totAr = 0n;
  let totAp = 0n;
  const rows = keys.map((key) => {
    const inflow = arIn.get(key) ?? 0n;
    const outflow = apOut.get(key) ?? 0n;
    const net = inflow - outflow;
    running += net;
    totAr += inflow;
    totAp += outflow;
    return {
      month: key,
      label: monthLabel(key),
      arIn: fmt(inflow),
      apOut: fmt(outflow),
      net: fmt(net),
      closing: fmt(running),
      arInvoices: arCount.get(key) ?? 0,
      apInvoices: apCount.get(key) ?? 0,
    };
  });
  return {
    asOf,
    months,
    opening: fmt(opening),
    rows,
    totals: { arIn: fmt(totAr), apOut: fmt(totAp), net: fmt(totAr - totAp), closing: fmt(running) },
    beyond: { ar: fmt(beyondAr), ap: fmt(beyondAp) },
  };
}

export async function cashProjectionCsv(
  db: Queryable,
  companyId: string,
  asOfRaw?: string,
  monthsRaw?: string,
) {
  const rep = await cashProjection(db, companyId, asOfRaw, monthsRaw);
  const rows: string[][] = rep.rows.map((r) => [
    r.month, r.label, r.arIn, r.apOut, r.net, r.closing,
    String(r.arInvoices), String(r.apInvoices),
  ]);
  rows.push(["TOTAL", "", rep.totals.arIn, rep.totals.apOut, rep.totals.net, rep.totals.closing, "", ""]);
  return {
    filename: `cash-projection-${rep.asOf.replace(/-/g, "")}.csv`,
    header: [
      "Bulan", "Label", "Piutang Masuk", "Utang Keluar", "Neto", "Saldo Kas & Bank Akhir",
      "Jumlah Faktur Piutang", "Jumlah Faktur Utang",
    ],
    rows,
  };
}

export async function financialFocus(db: Queryable, companyId: string, asOfRaw?: string) {
  const asOf = requireDate(asOfRaw, "asOf");
  const bs = await balanceSheet(db, companyId, asOf);
  const monthPeriod = asOf.slice(0, 7);
  const mr = monthRangeOf(monthPeriod);
  const plMonth = await incomeStatement(db, companyId, mr.from, mr.to);
  const ytdFrom = `${asOf.slice(0, 4)}-01-01`;
  const plYtd = await incomeStatement(db, companyId, ytdFrom, asOf);
  const s = buildRatioSnapshot(bs, plYtd);
  return {
    asOf,
    cashBank: fmt(await cashBalanceAt(db, companyId, asOf)),
    receivables: fmt(s.receivables),
    payables: fmt(s.payables),
    inventory: fmt(s.inventory),
    totalAssets: fmt(s.totalAssets),
    totalLiabilities: fmt(s.totalLiabilities),
    equity: fmt(dec(bs.equity)),
    retainedEarnings: bs.retainedEarnings,
    totalEquity: fmt(s.totalEquity),
    netWorth: fmt(s.totalAssets - s.totalLiabilities),
    month: {
      period: monthPeriod,
      from: mr.from,
      to: mr.to,
      revenue: plMonth.revenue,
      expense: plMonth.expense,
      netIncome: plMonth.netIncome,
    },
    yearToDate: {
      from: ytdFrom,
      to: asOf,
      revenue: plYtd.revenue,
      expense: plYtd.expense,
      netIncome: plYtd.netIncome,
    },
    ratios: {
      currentRatio: s.currentRatio,
      quickRatio: s.quickRatio,
      debtToAssetPct: s.debtToAssetPct,
      debtToEquityPct: s.debtToEquityPct,
      netMarginPct: s.netMarginPct,
      roaPct: s.roaPct,
      roePct: s.roePct,
    },
  };
}

export async function financialFocusCsv(db: Queryable, companyId: string, asOfRaw?: string) {
  const r = await financialFocus(db, companyId, asOfRaw);
  return {
    filename: `financial-focus-${r.asOf.replace(/-/g, "")}.csv`,
    header: ["Indikator", "Nilai"],
    rows: [
      ["Per Tanggal", r.asOf],
      ["Kas & Bank", r.cashBank],
      ["Piutang Usaha", r.receivables],
      ["Utang Usaha", r.payables],
      ["Persediaan", r.inventory],
      ["Total Aset", r.totalAssets],
      ["Total Liabilitas", r.totalLiabilities],
      ["Ekuitas (modal disetor)", r.equity],
      ["Laba (Rugi) Berjalan", r.retainedEarnings],
      ["Total Ekuitas", r.totalEquity],
      ["Kekayaan Bersih", r.netWorth],
      [`Pendapatan ${r.month.period}`, r.month.revenue],
      [`Beban ${r.month.period}`, r.month.expense],
      [`Laba Bersih ${r.month.period}`, r.month.netIncome],
      [`Pendapatan YTD s/d ${r.asOf}`, r.yearToDate.revenue],
      [`Beban YTD s/d ${r.asOf}`, r.yearToDate.expense],
      [`Laba Bersih YTD s/d ${r.asOf}`, r.yearToDate.netIncome],
      ["Rasio Lancar", r.ratios.currentRatio ?? ""],
      ["Rasio Cepat", r.ratios.quickRatio ?? ""],
      ["Utang/Aset (%)", r.ratios.debtToAssetPct ?? ""],
      ["Utang/Ekuitas (%)", r.ratios.debtToEquityPct ?? ""],
      ["Margin Bersih (%)", r.ratios.netMarginPct ?? ""],
      ["ROA (%)", r.ratios.roaPct ?? ""],
      ["ROE (%)", r.ratios.roePct ?? ""],
    ],
  };
}

export async function incomeStatementBudget(db: Queryable, companyId: string, periodRaw?: string) {
  const period = requireMonthPeriod(periodRaw);
  const { from, to } = monthRangeOf(period);
  const bv = await budgetVariance(db, companyId, period);
  const pl = await incomeStatement(db, companyId, from, to);
  const actualExpense = dec(pl.expense);
  const budgetExpense = dec(bv.totals.budget);
  const varianceExpense = budgetExpense - actualExpense;
  return {
    period,
    from,
    to,
    revenue: pl.revenue,
    actualExpense: fmt(actualExpense),
    budgetExpense: fmt(budgetExpense),
    varianceExpense: fmt(varianceExpense),
    varianceExpensePct: pct2(varianceExpense, actualExpense),
    netIncome: pl.netIncome,
    rows: bv.rows,
    totals: bv.totals,
  };
}

export async function incomeStatementBudgetCsv(db: Queryable, companyId: string, periodRaw?: string) {
  const rep = await incomeStatementBudget(db, companyId, periodRaw);
  const rows: string[][] = rep.rows.map((r) => [
    r.accountCode ?? "",
    r.accountName ?? "",
    r.budget,
    r.actual,
    r.variance,
    r.variancePct === null ? "" : String(r.variancePct),
    r.overBudget ? "YA" : "TIDAK",
  ]);
  rows.push(["", `TOTAL ANGGARAN BEBAN ${rep.period}`, rep.totals.budget, rep.totals.actual, rep.totals.variance, dec(rep.totals.actual) === 0n ? "" : pct2(dec(rep.totals.variance), dec(rep.totals.actual)) ?? "", ""]);
  rows.push(["", `PENDAPATAN ${rep.period}`, "", rep.revenue, "", "", ""]);
  rows.push(["", `BEBAN ${rep.period}`, rep.budgetExpense, rep.actualExpense, rep.varianceExpense, rep.varianceExpensePct ?? "", ""]);
  rows.push(["", `LABA BERSIH ${rep.period}`, "", rep.netIncome, "", "", ""]);
  return {
    filename: `income-statement-budget-${rep.period}.csv`,
    header: ["Kode Akun", "Nama Akun", "Anggaran", "Realisasi", "Selisih", "Selisih (%)", "Melebihi Anggaran"],
    rows,
  };
}

export async function financialCharts(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  granularityRaw?: string,
) {
  const { from, to } = requireRange(fromRaw, toRaw);
  const granularity = requireGranularity(granularityRaw);
  const columns = buildPeriodColumns(from, to, granularity);
  const points: Record<string, string | null>[] = [];
  for (const col of columns) {
    const bs = await balanceSheet(db, companyId, col.to);
    const pl = await incomeStatement(db, companyId, col.from, col.to);
    const s = buildRatioSnapshot(bs, pl);
    points.push({
      period: col.key,
      label: col.label,
      from: col.from,
      to: col.to,
      assets: fmt(s.totalAssets),
      liabilities: fmt(s.totalLiabilities),
      netWorth: fmt(s.totalAssets - s.totalLiabilities),
      revenue: fmt(s.revenue),
      expense: fmt(s.expense),
      netIncome: fmt(s.netIncome),
      currentRatio: s.currentRatio,
      roaPct: s.roaPct,
      roePct: s.roePct,
    });
  }
  const pick = (k: string) => points.map((p) => p[k] ?? null);
  return {
    from,
    to,
    granularity,
    labels: columns.map((c) => c.label),
    series: {
      assets: pick("assets"),
      liabilities: pick("liabilities"),
      netWorth: pick("netWorth"),
      revenue: pick("revenue"),
      expense: pick("expense"),
      netIncome: pick("netIncome"),
      currentRatio: pick("currentRatio"),
      roaPct: pick("roaPct"),
      roePct: pick("roePct"),
    },
    points,
  };
}

export async function financialChartsCsv(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  granularityRaw?: string,
) {
  const rep = await financialCharts(db, companyId, fromRaw, toRaw, granularityRaw);
  return {
    filename: `financial-charts-${rep.from}-${rep.to}.csv`,
    header: ["Periode", "Aset", "Liabilitas", "Kekayaan Bersih", "Pendapatan", "Beban", "Laba Bersih", "Rasio Lancar", "ROA (%)", "ROE (%)"],
    rows: rep.points.map((p) => [
      p.label ?? "", p.assets ?? "", p.liabilities ?? "", p.netWorth ?? "", p.revenue ?? "",
      p.expense ?? "", p.netIncome ?? "", p.currentRatio ?? "", p.roaPct ?? "", p.roePct ?? "",
    ]),
  };
}
