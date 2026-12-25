import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber, postJournal, reverseJournal } from "../ledger.js";
import { pph21Annual, pph21Ter, PTKP_STATUSES, terCategory, terRate } from "./pph21.js";

function validatePtkp(status: string): void {
  if (!PTKP_STATUSES.includes(status)) throw new LedgerError("Invalid PTKP status", 400);
}

async function accountByCode(db: Queryable, companyId: string, code: string): Promise<string> {
  const r = await db.query<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = $2`,
    [companyId, code],
  );
  if (!r.rows.length) throw new LedgerError(`Account code not found: ${code}`, 404);
  return r.rows[0].id;
}

function nonNeg(v: unknown, label: string): bigint {
  if (v === undefined || v === null || v === "") return 0n;
  const n = dec(v as string | number);
  if (n < 0n) throw new LedgerError(`${label} cannot be negative`, 400);
  return n;
}

// ------------------------------------------------------------ employees

function employeeJson(row: {
  id: string; name: string; npwp: string; position: string; ptkp_status: string;
  base_salary: string; allowance: string; pension_contribution: string; bpjs_health: string; is_active: boolean;
}) {
  return {
    id: row.id,
    name: row.name,
    npwp: row.npwp,
    position: row.position,
    ptkp_status: row.ptkp_status,
    base_salary: fmt(dec(row.base_salary)),
    allowance: fmt(dec(row.allowance)),
    pension_contribution: fmt(dec(row.pension_contribution)),
    bpjs_health: fmt(dec(row.bpjs_health)),
    is_active: Boolean(row.is_active),
  };
}

// Iuran pensiun/BPJS payable account; created on first use so older companies keep working.
async function deductionAccount(db: Queryable, companyId: string): Promise<string> {
  const r = await db.query<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = '2210'`,
    [companyId],
  );
  if (r.rows.length) return r.rows[0].id;
  const id = randomUUID();
  await db.query(
    `INSERT INTO accounts (id, company_id, code, name, type, normal)
     VALUES ($1, $2, '2210', 'Utang Iuran Pensiun & BPJS', 'LIABILITY', 'CREDIT')`,
    [id, companyId],
  );
  return id;
}

export async function listEmployees(db: Queryable, companyId: string) {
  const r = await db.query<{
    id: string; name: string; npwp: string; position: string; ptkp_status: string;
    base_salary: string; allowance: string; pension_contribution: string; bpjs_health: string; is_active: boolean;
  }>(
    `SELECT id, name, npwp, position, ptkp_status, base_salary, allowance, pension_contribution, bpjs_health, is_active
       FROM employees WHERE company_id = $1 ORDER BY name`,
    [companyId],
  );
  return { data: r.rows.map(employeeJson) };
}

export async function createEmployee(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    name?: string; npwp?: string; position?: string; ptkpStatus?: string;
    baseSalary?: string | number; allowance?: string | number;
    pensionContribution?: string | number; bpjsHealth?: string | number;
  },
) {
  if (!body?.name) throw new LedgerError("name required", 400);
  const ptkpStatus = body.ptkpStatus ?? "TK/0";
  validatePtkp(ptkpStatus);
  const baseSalary = nonNeg(body.baseSalary, "baseSalary");
  const allowance = nonNeg(body.allowance, "allowance");
  const pension = nonNeg(body.pensionContribution, "pensionContribution");
  const bpjs = nonNeg(body.bpjsHealth, "bpjsHealth");
  const id = randomUUID();
  await db.query(
    `INSERT INTO employees (id, company_id, name, npwp, position, ptkp_status, base_salary, allowance, pension_contribution, bpjs_health)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [id, ctx.companyId, body.name, body.npwp ?? "", body.position ?? "", ptkpStatus, fmt(baseSalary), fmt(allowance), fmt(pension), fmt(bpjs)],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "CREATE", entity: "employee", entityId: id, detail: { name: body.name } });
  const r = await db.query<{
    id: string; name: string; npwp: string; position: string; ptkp_status: string;
    base_salary: string; allowance: string; pension_contribution: string; bpjs_health: string; is_active: boolean;
  }>(`SELECT id, name, npwp, position, ptkp_status, base_salary, allowance, pension_contribution, bpjs_health, is_active FROM employees WHERE id = $1`, [id]);
  return employeeJson(r.rows[0]);
}

export async function updateEmployee(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: {
    name?: string; npwp?: string; position?: string; ptkpStatus?: string;
    baseSalary?: string | number; allowance?: string | number;
    pensionContribution?: string | number; bpjsHealth?: string | number; isActive?: boolean;
  },
) {
  const r = await db.query<{
    id: string; name: string; npwp: string; position: string; ptkp_status: string;
    base_salary: string; allowance: string; pension_contribution: string; bpjs_health: string; is_active: boolean;
  }>(`SELECT id, name, npwp, position, ptkp_status, base_salary, allowance, pension_contribution, bpjs_health, is_active FROM employees WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  const cur = r.rows[0];
  if (!cur) throw new LedgerError("Employee not found", 404);
  const baseSalary = body.baseSalary === undefined ? dec(cur.base_salary) : nonNeg(body.baseSalary, "baseSalary");
  const allowance = body.allowance === undefined ? dec(cur.allowance) : nonNeg(body.allowance, "allowance");
  const pension = body.pensionContribution === undefined ? dec(cur.pension_contribution) : nonNeg(body.pensionContribution, "pensionContribution");
  const bpjs = body.bpjsHealth === undefined ? dec(cur.bpjs_health) : nonNeg(body.bpjsHealth, "bpjsHealth");
  const name = body.name ?? cur.name;
  const npwp = body.npwp ?? cur.npwp;
  const position = body.position ?? cur.position;
  const ptkp = body.ptkpStatus ?? cur.ptkp_status;
  validatePtkp(ptkp);
  const isActive = body.isActive === undefined ? cur.is_active : body.isActive;
  await db.query(
    `UPDATE employees SET name=$1, npwp=$2, position=$3, ptkp_status=$4, base_salary=$5, allowance=$6, pension_contribution=$7, bpjs_health=$8, is_active=$9
      WHERE id = $10 AND company_id = $11`,
    [name, npwp, position, ptkp, fmt(baseSalary), fmt(allowance), fmt(pension), fmt(bpjs), isActive, id, ctx.companyId],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "UPDATE", entity: "employee", entityId: id, detail: { name } });
  return employeeJson({
    id, name, npwp, position, ptkp_status: ptkp, base_salary: fmt(baseSalary), allowance: fmt(allowance),
    pension_contribution: fmt(pension), bpjs_health: fmt(bpjs), is_active: isActive,
  });
}

// ------------------------------------------------------------ payrolls

export async function createPayroll(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    employeeId?: string;
    date?: string;
    period?: string;
    bankAccountId?: string;
    gross?: string | number;
    pph21Rate?: string | number;
    calculation?: string;
    pensionContribution?: string | number;
    bpjsHealth?: string | number;
    kind?: string;
  },
) {
  if (!body?.employeeId || !body?.date || !body?.period || !body?.bankAccountId) {
    throw new LedgerError("employeeId, date, period and bankAccountId required", 400);
  }
  if (!/^\d{4}-\d{2}$/.test(body.period)) throw new LedgerError("period must be YYYY-MM", 400);

  const calculation = body.calculation ?? "RATE";
  if (calculation !== "RATE" && calculation !== "TER" && calculation !== "ANNUAL" && calculation !== "TRUE_UP") {
    throw new LedgerError("Invalid calculation", 400);
  }
  const kind = body.kind ?? "REGULAR";
  if (kind !== "REGULAR" && kind !== "THR" && kind !== "BONUS") throw new LedgerError("Invalid payroll kind", 400);

  const emp = await db.query<{
    id: string; name: string; ptkp_status: string; base_salary: string; allowance: string;
    pension_contribution: string; bpjs_health: string; is_active: boolean;
  }>(
    `SELECT id, name, ptkp_status, base_salary, allowance, pension_contribution, bpjs_health, is_active FROM employees WHERE id = $1 AND company_id = $2`,
    [body.employeeId, ctx.companyId],
  );
  const employee = emp.rows[0];
  if (!employee || !employee.is_active) throw new LedgerError("Employee not found or inactive", 400);

  const bank = await db.query<{ id: string; account_id: string }>(
    `SELECT id, account_id FROM bank_accounts WHERE id = $1 AND company_id = $2`,
    [body.bankAccountId, ctx.companyId],
  );
  const bankRow = bank.rows[0];
  if (!bankRow) throw new LedgerError("Bank account not found", 400);

  let gross = dec(employee.base_salary) + dec(employee.allowance);
  if (body.gross !== undefined && body.gross !== null && body.gross !== "") gross = dec(body.gross);
  if (gross <= 0n) throw new LedgerError("Gross salary must be positive", 400);

  const pension = body.pensionContribution === undefined || body.pensionContribution === null || body.pensionContribution === ""
    ? dec(employee.pension_contribution)
    : nonNeg(body.pensionContribution, "pensionContribution");
  const bpjs = body.bpjsHealth === undefined || body.bpjsHealth === null || body.bpjsHealth === ""
    ? dec(employee.bpjs_health)
    : nonNeg(body.bpjsHealth, "bpjsHealth");
  const deductions = pension + bpjs;
  if (deductions > gross) throw new LedgerError("Deductions exceed gross salary", 400);

  let pph21: bigint;
  let pph21Info: Record<string, unknown>;
  if (calculation === "TER") {
    const grossStr = fmt(gross);
    const taxRupiah = pph21Ter(grossStr, employee.ptkp_status);
    pph21 = BigInt(taxRupiah) * 10000n;
    pph21Info = {
      calculation: "TER",
      ptkpStatus: employee.ptkp_status,
      terCategory: terCategory(employee.ptkp_status),
      terRate: terRate(grossStr, employee.ptkp_status),
    };
  } else if (calculation === "ANNUAL") {
    const annualGross = gross * 12n;
    const annual = pph21Annual(fmt(annualGross), employee.ptkp_status, fmt(pension * 12n));
    const monthlyRupiah = BigInt(annual.tax) / 12n;
    pph21 = monthlyRupiah * 10000n;
    pph21Info = {
      calculation: "ANNUAL",
      ptkpStatus: employee.ptkp_status,
      annualGross: Number(fmt(annualGross)),
      biayaJabatan: annual.biayaJabatan,
      pension: annual.pension,
      pkp: annual.pkp,
      annualTax: annual.tax,
    };
  } else if (calculation === "TRUE_UP") {
    const year = body.period.slice(0, 4);
    const ytd = await db.query<{ gross: string; pph21: string; pension: string }>(
      `SELECT COALESCE(SUM(gross),0) AS gross, COALESCE(SUM(pph21),0) AS pph21,
              COALESCE(SUM(pension_contribution),0) AS pension
         FROM payrolls
        WHERE company_id = $1 AND employee_id = $2 AND period LIKE $3
          AND COALESCE(status, 'POSTED') <> 'VOID'`,
      [ctx.companyId, employee.id, `${year}-%`],
    );
    const ytdGross = dec(ytd.rows[0].gross);
    const ytdPph = dec(ytd.rows[0].pph21);
    const annualGross = ytdGross + gross;
    const annualPension = dec(ytd.rows[0].pension) + pension;
    const annual = pph21Annual(fmt(annualGross), employee.ptkp_status, fmt(annualPension));
    const annualTax = BigInt(annual.tax) * 10000n;
    pph21 = annualTax - ytdPph; // negative = refund of prior over-withholding
    pph21Info = {
      calculation: "TRUE_UP",
      ptkpStatus: employee.ptkp_status,
      annualGross: Number(fmt(annualGross)),
      pension: annual.pension,
      pkp: annual.pkp,
      annualTax: annual.tax,
      ytdWithheld: fmt(ytdPph),
      adjustment: fmt(pph21),
    };
  } else {
    let ratePct = 0n;
    if (body.pph21Rate !== undefined && body.pph21Rate !== null && body.pph21Rate !== "") {
      ratePct = dec(body.pph21Rate);
      if (ratePct < 0n || ratePct > dec("100")) throw new LedgerError("pph21Rate must be between 0 and 100", 400);
    } else {
      const t = await db.query<{ rate: string }>(
        `SELECT rate FROM taxes WHERE company_id = $1 AND kind = 'PPH21' AND is_active = true ORDER BY code LIMIT 1`,
        [ctx.companyId],
      );
      if (t.rows.length) ratePct = dec(t.rows[0].rate);
    }
    pph21 = (gross * ratePct) / (100n * 10000n);
    pph21Info = { calculation: "RATE", ptkpStatus: employee.ptkp_status };
  }
  const net = gross - pph21 - deductions;

  const salaryAccount = await accountByCode(db, ctx.companyId, "6100");
  const taxAccount = await accountByCode(db, ctx.companyId, "2200");
  const lines: { accountId: string; debit?: string; credit?: string }[] = [
    { accountId: salaryAccount, debit: fmt(gross) },
  ];
  if (pph21 > 0n) lines.push({ accountId: taxAccount, credit: fmt(pph21) });
  else if (pph21 < 0n) lines.push({ accountId: taxAccount, debit: fmt(-pph21) });
  if (deductions > 0n) {
    const deductionAcc = await deductionAccount(db, ctx.companyId);
    lines.push({ accountId: deductionAcc, credit: fmt(deductions) });
  }
  lines.push({ accountId: bankRow.account_id, credit: fmt(net) });

  const number = await nextNumber(db, ctx.companyId, "PRL", "payrolls");
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date: body.date,
    memo: `Payroll ${employee.name} ${body.period}`,
    source: number,
    userId: ctx.userId,
    lines,
  });

  const id = randomUUID();
  await db.query(
    `INSERT INTO payrolls
       (id, company_id, number, date, period, employee_id, gross, pph21, net, bank_account_id, journal_id, calculation, pph21_info, pension_contribution, bpjs_health, kind)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [
      id, ctx.companyId, number, body.date, body.period, employee.id,
      fmt(gross), fmt(pph21), fmt(net), bankRow.id, journal.id, calculation, JSON.stringify(pph21Info),
      fmt(pension), fmt(bpjs), kind,
    ],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "POST", entity: "payroll", entityId: id, detail: { number, journal: journal.number } });
  return {
    id,
    number,
    date: body.date,
    period: body.period,
    employee_id: employee.id,
    employee_name: employee.name,
    ptkp_status: employee.ptkp_status,
    calculation,
    kind,
    gross: fmt(gross),
    pph21: fmt(pph21),
    pension_contribution: fmt(pension),
    bpjs_health: fmt(bpjs),
    total_deductions: fmt(deductions),
    net: fmt(net),
    pph21_info: pph21Info,
    bank_account_id: bankRow.id,
    journal_id: journal.id,
    journal_number: journal.number,
    status: "POSTED",
  };
}

export async function listPayrolls(db: Queryable, companyId: string, period?: string) {
  const where = ["p.company_id = $1"];
  const params: unknown[] = [companyId];
  if (period) { params.push(period); where.push(`p.period = $${params.length}`); }
  const r = await db.query<{
    id: string; number: string; date: string; period: string; employee_id: string;
    employee_name: string; ptkp_status: string | null; gross: string; pph21: string;
    pension_contribution: string; bpjs_health: string; net: string;
    bank_account_id: string; bank_name: string; journal_id: string; status: string;
    calculation: string; pph21_info: unknown; kind: string;
  }>(
    `SELECT p.id, p.number, p.date, p.period, p.employee_id, e.name AS employee_name,
            e.ptkp_status, p.gross, p.pph21, p.pension_contribution, p.bpjs_health, p.net,
            p.bank_account_id, b.name AS bank_name, p.journal_id, p.status, p.calculation, p.pph21_info,
            p.kind
       FROM payrolls p
       LEFT JOIN employees e ON e.id = p.employee_id
       LEFT JOIN bank_accounts b ON b.id = p.bank_account_id
      WHERE ${where.join(" AND ")}
      ORDER BY p.date DESC, p.number DESC`,
    params,
  );
  return {
    data: r.rows.map((row) => ({
      ...row,
      date: String(row.date).slice(0, 10),
      gross: fmt(dec(row.gross)),
      pph21: fmt(dec(row.pph21)),
      pension_contribution: fmt(dec(row.pension_contribution)),
      bpjs_health: fmt(dec(row.bpjs_health)),
      net: fmt(dec(row.net)),
      pph21_info: typeof row.pph21_info === "string" ? JSON.parse(row.pph21_info) : row.pph21_info,
    })),
  };
}

export async function voidPayroll(db: Queryable, ctx: { companyId: string; userId: string }, id: string) {
  const r = await db.query<{ id: string; number: string; journal_id: string; status: string }>(
    `SELECT id, number, journal_id, status FROM payrolls WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const row = r.rows[0];
  if (!row) throw new LedgerError("Payroll not found", 404);
  if (row.status === "VOID") throw new LedgerError("Payroll already void", 400);
  const rev = await reverseJournal(db, ctx.companyId, row.journal_id, { userId: ctx.userId, memo: `Reversal of payroll ${row.number}` });
  await db.query(`UPDATE payrolls SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "VOID", entity: "payroll", entityId: id, detail: { number: row.number, reversal: rev.number } });
  return { id, number: row.number, status: "VOID", reversal_number: rev.number };
}

export async function payrollSummary(db: Queryable, companyId: string, period?: string) {
  if (!period || !/^\d{4}-\d{2}$/.test(period)) throw new LedgerError("period required (YYYY-MM)", 400);
  const r = await db.query<{
    number: string; date: string; employee_name: string; gross: string; pph21: string;
    pension_contribution: string; bpjs_health: string; net: string;
  }>(
    `SELECT p.number, p.date, e.name AS employee_name, p.gross, p.pph21, p.pension_contribution, p.bpjs_health, p.net
       FROM payrolls p LEFT JOIN employees e ON e.id = p.employee_id
      WHERE p.company_id = $1 AND p.period = $2 AND p.status = 'POSTED'
      ORDER BY p.date, p.number`,
    [companyId, period],
  );
  let totalGross = 0n;
  let totalPph = 0n;
  let totalPension = 0n;
  let totalBpjs = 0n;
  let totalNet = 0n;
  const rows = r.rows.map((row) => {
    const g = dec(row.gross);
    const t = dec(row.pph21);
    const pn = dec(row.pension_contribution);
    const bp = dec(row.bpjs_health);
    const n = dec(row.net);
    totalGross += g;
    totalPph += t;
    totalPension += pn;
    totalBpjs += bp;
    totalNet += n;
    return {
      number: row.number,
      date: String(row.date).slice(0, 10),
      employee_name: row.employee_name,
      gross: fmt(g),
      pph21: fmt(t),
      pension_contribution: fmt(pn),
      bpjs_health: fmt(bp),
      net: fmt(n),
    };
  });
  return {
    period,
    total_gross: fmt(totalGross),
    total_pph21: fmt(totalPph),
    total_pension: fmt(totalPension),
    total_bpjs: fmt(totalBpjs),
    total_net: fmt(totalNet),
    rows,
  };
}
