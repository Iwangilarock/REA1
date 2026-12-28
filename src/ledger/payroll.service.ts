import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber, postJournal, reverseJournal } from "../ledger.js";
import { pph21Annual, pph21Ter, PTKP_STATUSES, terCategory, terRate } from "./pph21.js";
import { isValidDateStr } from "./terms.js";
import { assertModuleEnabled, getModulePreferenceValues } from "./module-preferences.service.js";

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

const PAYROLL_CALCS = ["RATE", "TER", "ANNUAL", "TRUE_UP", "INCREMENTAL"];

function dateOnly(v: unknown): string {
  if (v instanceof Date) {
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, "0");
    const d = String(v.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  return String(v).slice(0, 10);
}

function normalizeStartDate(v: unknown): string | null {
  if (v === undefined || v === null || v === "") return null;
  const s = String(v);
  const full = /^\d{4}-\d{2}$/.test(s) ? `${s}-01` : s;
  if (!isValidDateStr(full)) throw new LedgerError("pphStartDate must be YYYY-MM or YYYY-MM-DD", 400);
  return full;
}

// PPh 21 masa due date: the 10th of the month after the payroll period.
function pphDueDate(period: string): string {
  const [y, m] = period.split("-").map(Number);
  return new Date(Date.UTC(y, m, 10)).toISOString().slice(0, 10);
}

async function findAccount(db: Queryable, companyId: string, id: string | undefined, label: string): Promise<string | null> {
  if (id === undefined || id === null || id === "") return null;
  const r = await db.query<{ id: string }>(`SELECT id FROM accounts WHERE id = $1 AND company_id = $2`, [id, companyId]);
  if (!r.rows.length) throw new LedgerError(`${label} not found`, 400);
  return r.rows[0].id;
}

// Utang Gaji payable account (default 2211); created on first use like deductionAccount.
async function payableAccount(db: Queryable, companyId: string, code = "2211"): Promise<string> {
  const r = await db.query<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = $2`,
    [companyId, code],
  );
  if (r.rows.length) return r.rows[0].id;
  if (code !== "2211") throw new LedgerError(`Account code not found: ${code}`, 400);
  const id = randomUUID();
  await db.query(
    `INSERT INTO accounts (id, company_id, code, name, type, normal)
     VALUES ($1, $2, '2211', 'Utang Gaji', 'LIABILITY', 'CREDIT')`,
    [id, companyId],
  );
  return id;
}

// ------------------------------------------------------------ employees

const EMPLOYMENT_STATUSES = ["PERMANENT", "CONTRACT", "PART_TIME", "INTERN"];

function validateEmploymentStatus(status: string): void {
  if (!EMPLOYMENT_STATUSES.includes(status)) throw new LedgerError("Invalid employment status", 400);
}

type EmployeeRow = {
  id: string; name: string; npwp: string; position: string; ptkp_status: string;
  base_salary: string; allowance: string; pension_contribution: string; bpjs_health: string; is_active: boolean;
  taxable: boolean; pph_start_date: string | Date | null; prior_gross: string; prior_pph21: string;
  address: string; id_number: string; employment_status: string; is_salesperson: boolean; login_enabled: boolean;
  bank_name: string; bank_account_number: string; bank_account_name: string;
};

const EMPLOYEE_COLS =
  "id, name, npwp, position, ptkp_status, base_salary, allowance, pension_contribution, bpjs_health, is_active, taxable, pph_start_date, prior_gross, prior_pph21, address, id_number, employment_status, is_salesperson, login_enabled, bank_name, bank_account_number, bank_account_name";

function employeeJson(row: EmployeeRow) {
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
    taxable: Boolean(row.taxable),
    pph_start_date: row.pph_start_date ? dateOnly(row.pph_start_date) : null,
    prior_gross: fmt(dec(row.prior_gross)),
    prior_pph21: fmt(dec(row.prior_pph21)),
    address: row.address,
    id_number: row.id_number,
    employment_status: row.employment_status,
    is_salesperson: Boolean(row.is_salesperson),
    login_enabled: Boolean(row.login_enabled),
    bank_name: row.bank_name,
    bank_account_number: row.bank_account_number,
    bank_account_name: row.bank_account_name,
  };
}

// Iuran pensiun/BPJS payable account; created on first use so older companies keep working.
async function deductionAccount(db: Queryable, companyId: string, code = "2210"): Promise<string> {
  const r = await db.query<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = $2`,
    [companyId, code],
  );
  if (r.rows.length) return r.rows[0].id;
  if (code !== "2210") throw new LedgerError(`Account code not found: ${code}`, 400);
  const id = randomUUID();
  await db.query(
    `INSERT INTO accounts (id, company_id, code, name, type, normal)
     VALUES ($1, $2, '2210', 'Utang Iuran Pensiun & BPJS', 'LIABILITY', 'CREDIT')`,
    [id, companyId],
  );
  return id;
}

export async function listEmployees(db: Queryable, companyId: string) {
  const r = await db.query<EmployeeRow>(
    `SELECT ${EMPLOYEE_COLS}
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
    taxable?: boolean; pphStartDate?: string | null;
    priorGross?: string | number; priorPph21?: string | number;
    address?: string; idNumber?: string; employmentStatus?: string;
    isSalesperson?: boolean; loginEnabled?: boolean;
    bankName?: string; bankAccountNumber?: string; bankAccountName?: string;
  },
) {
  await assertModuleEnabled(db, ctx.companyId, "payroll");

  if (!body?.name) throw new LedgerError("name required", 400);
  const ptkpStatus = body.ptkpStatus ?? "TK/0";
  validatePtkp(ptkpStatus);
  const baseSalary = nonNeg(body.baseSalary, "baseSalary");
  const allowance = nonNeg(body.allowance, "allowance");
  const pension = nonNeg(body.pensionContribution, "pensionContribution");
  const bpjs = nonNeg(body.bpjsHealth, "bpjsHealth");
  const taxable = body.taxable === undefined ? true : Boolean(body.taxable);
  const pphStartDate = normalizeStartDate(body.pphStartDate);
  const priorGross = nonNeg(body.priorGross, "priorGross");
  const priorPph21 = nonNeg(body.priorPph21, "priorPph21");
  const employmentStatus = body.employmentStatus ?? "PERMANENT";
  validateEmploymentStatus(employmentStatus);
  const id = randomUUID();
  await db.query(
    `INSERT INTO employees
       (id, company_id, name, npwp, position, ptkp_status, base_salary, allowance, pension_contribution, bpjs_health,
        taxable, pph_start_date, prior_gross, prior_pph21,
        address, id_number, employment_status, is_salesperson, login_enabled, bank_name, bank_account_number, bank_account_name)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`,
    [
      id, ctx.companyId, body.name, body.npwp ?? "", body.position ?? "", ptkpStatus,
      fmt(baseSalary), fmt(allowance), fmt(pension), fmt(bpjs),
      taxable, pphStartDate, fmt(priorGross), fmt(priorPph21),
      body.address ?? "", body.idNumber ?? "", employmentStatus,
      Boolean(body.isSalesperson), Boolean(body.loginEnabled),
      body.bankName ?? "", body.bankAccountNumber ?? "", body.bankAccountName ?? "",
    ],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "CREATE", entity: "employee", entityId: id, detail: { name: body.name } });
  const r = await db.query<EmployeeRow>(`SELECT ${EMPLOYEE_COLS} FROM employees WHERE id = $1`, [id]);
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
    taxable?: boolean; pphStartDate?: string | null;
    priorGross?: string | number; priorPph21?: string | number;
    address?: string; idNumber?: string; employmentStatus?: string;
    isSalesperson?: boolean; loginEnabled?: boolean;
    bankName?: string; bankAccountNumber?: string; bankAccountName?: string;
  },
) {
  const r = await db.query<EmployeeRow>(
    `SELECT ${EMPLOYEE_COLS} FROM employees WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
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
  const taxable = body.taxable === undefined ? Boolean(cur.taxable) : Boolean(body.taxable);
  const pphStartDate = body.pphStartDate === undefined
    ? (cur.pph_start_date ? dateOnly(cur.pph_start_date) : null)
    : normalizeStartDate(body.pphStartDate);
  const priorGross = body.priorGross === undefined ? dec(cur.prior_gross) : nonNeg(body.priorGross, "priorGross");
  const priorPph21 = body.priorPph21 === undefined ? dec(cur.prior_pph21) : nonNeg(body.priorPph21, "priorPph21");
  const employmentStatus = body.employmentStatus ?? cur.employment_status;
  validateEmploymentStatus(employmentStatus);
  const address = body.address ?? cur.address;
  const idNumber = body.idNumber ?? cur.id_number;
  const isSalesperson = body.isSalesperson === undefined ? Boolean(cur.is_salesperson) : Boolean(body.isSalesperson);
  const loginEnabled = body.loginEnabled === undefined ? Boolean(cur.login_enabled) : Boolean(body.loginEnabled);
  const bankName = body.bankName ?? cur.bank_name;
  const bankAccountNumber = body.bankAccountNumber ?? cur.bank_account_number;
  const bankAccountName = body.bankAccountName ?? cur.bank_account_name;
  await db.query(
    `UPDATE employees SET name=$1, npwp=$2, position=$3, ptkp_status=$4, base_salary=$5, allowance=$6,
            pension_contribution=$7, bpjs_health=$8, is_active=$9,
            taxable=$10, pph_start_date=$11, prior_gross=$12, prior_pph21=$13,
            address=$14, id_number=$15, employment_status=$16, is_salesperson=$17, login_enabled=$18,
            bank_name=$19, bank_account_number=$20, bank_account_name=$21
      WHERE id = $22 AND company_id = $23`,
    [
      name, npwp, position, ptkp, fmt(baseSalary), fmt(allowance), fmt(pension), fmt(bpjs), isActive,
      taxable, pphStartDate, fmt(priorGross), fmt(priorPph21),
      address, idNumber, employmentStatus, isSalesperson, loginEnabled,
      bankName, bankAccountNumber, bankAccountName, id, ctx.companyId,
    ],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "UPDATE", entity: "employee", entityId: id, detail: { name } });
  const updated = await db.query<EmployeeRow>(`SELECT ${EMPLOYEE_COLS} FROM employees WHERE id = $1`, [id]);
  return employeeJson(updated.rows[0]);
}

// ------------------------------------------------------------ salary components

const COMPONENT_TYPES = ["EARNING", "DEDUCTION"];

type ComponentRow = {
  id: string; code: string; name: string; type: string; account_id: string | null;
  account_code: string | null; account_name: string | null; is_taxable: boolean; is_active: boolean;
};

function componentJson(row: ComponentRow) {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    type: row.type,
    account_id: row.account_id,
    account_code: row.account_code,
    account_name: row.account_name,
    is_taxable: Boolean(row.is_taxable),
    is_active: Boolean(row.is_active),
  };
}

export async function listSalaryComponents(db: Queryable, companyId: string) {
  const r = await db.query<ComponentRow>(
    `SELECT sc.id, sc.code, sc.name, sc.type, sc.account_id, a.code AS account_code, a.name AS account_name,
            sc.is_taxable, sc.is_active
       FROM salary_components sc
       LEFT JOIN accounts a ON a.id = sc.account_id
      WHERE sc.company_id = $1
      ORDER BY sc.code`,
    [companyId],
  );
  return { data: r.rows.map(componentJson) };
}

export async function createSalaryComponent(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    code?: string; name?: string; type?: string; accountId?: string | null;
    isTaxable?: boolean; isActive?: boolean;
  },
) {
  await assertModuleEnabled(db, ctx.companyId, "payroll");

  const code = (body?.code ?? "").trim().toUpperCase();
  if (!code) throw new LedgerError("code required", 400);
  const name = (body?.name ?? "").trim();
  if (!name) throw new LedgerError("name required", 400);
  const type = body.type ?? "EARNING";
  if (!COMPONENT_TYPES.includes(type)) throw new LedgerError("Invalid component type", 400);
  const accountId = await findAccount(db, ctx.companyId, body.accountId ?? undefined, "Account");
  const dup = await db.query<{ id: string }>(
    `SELECT id FROM salary_components WHERE company_id = $1 AND code = $2`,
    [ctx.companyId, code],
  );
  if (dup.rows.length) throw new LedgerError("Salary component code already exists", 400);
  const isTaxable = body.isTaxable === undefined ? true : Boolean(body.isTaxable);
  const isActive = body.isActive === undefined ? true : Boolean(body.isActive);
  const id = randomUUID();
  await db.query(
    `INSERT INTO salary_components (id, company_id, code, name, type, account_id, is_taxable, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [id, ctx.companyId, code, name, type, accountId, isTaxable, isActive],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "CREATE", entity: "salary_component", entityId: id, detail: { code, name } });
  const r = await db.query<ComponentRow>(
    `SELECT sc.id, sc.code, sc.name, sc.type, sc.account_id, a.code AS account_code, a.name AS account_name,
            sc.is_taxable, sc.is_active
       FROM salary_components sc
       LEFT JOIN accounts a ON a.id = sc.account_id
      WHERE sc.id = $1`,
    [id],
  );
  return componentJson(r.rows[0]);
}

export async function updateSalaryComponent(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: {
    code?: string; name?: string; type?: string; accountId?: string | null;
    isTaxable?: boolean; isActive?: boolean;
  },
) {
  const cur = await db.query<ComponentRow>(
    `SELECT sc.id, sc.code, sc.name, sc.type, sc.account_id, a.code AS account_code, a.name AS account_name,
            sc.is_taxable, sc.is_active
       FROM salary_components sc
       LEFT JOIN accounts a ON a.id = sc.account_id
      WHERE sc.id = $1 AND sc.company_id = $2`,
    [id, ctx.companyId],
  );
  const row = cur.rows[0];
  if (!row) throw new LedgerError("Salary component not found", 404);
  const code = body.code === undefined ? row.code : body.code.trim().toUpperCase();
  if (!code) throw new LedgerError("code required", 400);
  const name = body.name === undefined ? row.name : body.name.trim();
  if (!name) throw new LedgerError("name required", 400);
  const type = body.type ?? row.type;
  if (!COMPONENT_TYPES.includes(type)) throw new LedgerError("Invalid component type", 400);
  const accountId = body.accountId === undefined
    ? row.account_id
    : await findAccount(db, ctx.companyId, body.accountId ?? "", "Account");
  if (code !== row.code) {
    const dup = await db.query<{ id: string }>(
      `SELECT id FROM salary_components WHERE company_id = $1 AND code = $2 AND id <> $3`,
      [ctx.companyId, code, id],
    );
    if (dup.rows.length) throw new LedgerError("Salary component code already exists", 400);
  }
  const isTaxable = body.isTaxable === undefined ? Boolean(row.is_taxable) : Boolean(body.isTaxable);
  const isActive = body.isActive === undefined ? Boolean(row.is_active) : Boolean(body.isActive);
  await db.query(
    `UPDATE salary_components
        SET code = $1, name = $2, type = $3, account_id = $4, is_taxable = $5, is_active = $6
      WHERE id = $7 AND company_id = $8`,
    [code, name, type, accountId, isTaxable, isActive, id, ctx.companyId],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "UPDATE", entity: "salary_component", entityId: id, detail: { code, name } });
  const r = await db.query<ComponentRow>(
    `SELECT sc.id, sc.code, sc.name, sc.type, sc.account_id, a.code AS account_code, a.name AS account_name,
            sc.is_taxable, sc.is_active
       FROM salary_components sc
       LEFT JOIN accounts a ON a.id = sc.account_id
      WHERE sc.id = $1`,
    [id],
  );
  return componentJson(r.rows[0]);
}

export async function deleteSalaryComponent(db: Queryable, ctx: { companyId: string; userId: string }, id: string) {
  const cur = await db.query<{ id: string }>(
    `SELECT id FROM salary_components WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  if (!cur.rows.length) throw new LedgerError("Salary component not found", 404);
  const used = await db.query<{ id: string }>(
    `SELECT id FROM payroll_components WHERE company_id = $1 AND component_id = $2 LIMIT 1`,
    [ctx.companyId, id],
  );
  if (used.rows.length) throw new LedgerError("Salary component is in use", 400);
  await db.query(`DELETE FROM salary_components WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "DELETE", entity: "salary_component", entityId: id, detail: {} });
  return { id, deleted: true };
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
    salaryAccountId?: string;
    pph21AccountId?: string;
    pph21DueDate?: string;
    paymentMethod?: string;
    components?: { componentId?: string; amount?: string | number }[];
  },
) {
  await assertModuleEnabled(db, ctx.companyId, "payroll");

  if (!body?.employeeId || !body?.date || !body?.period) {
    throw new LedgerError("employeeId, date and period required", 400);
  }
  if (!isValidDateStr(body.date)) throw new LedgerError("Invalid date", 400);
  if (!/^\d{4}-\d{2}$/.test(body.period)) throw new LedgerError("period must be YYYY-MM", 400);

  if (body.calculation !== undefined && body.calculation !== "" && !PAYROLL_CALCS.includes(body.calculation)) {
    throw new LedgerError("Invalid calculation", 400);
  }
  const kind = body.kind ?? "REGULAR";
  if (kind !== "REGULAR" && kind !== "THR" && kind !== "BONUS") throw new LedgerError("Invalid payroll kind", 400);

  const paymentMethod = body.paymentMethod ?? "BANK";
  if (paymentMethod !== "BANK" && paymentMethod !== "PAYABLE") throw new LedgerError("Invalid payment method", 400);
  if (paymentMethod === "BANK" && !body.bankAccountId) throw new LedgerError("bankAccountId required", 400);

  const emp = await db.query<{
    id: string; name: string; ptkp_status: string; base_salary: string; allowance: string;
    pension_contribution: string; bpjs_health: string; is_active: boolean;
    taxable: boolean; pph_start_date: string | Date | null; prior_gross: string; prior_pph21: string;
  }>(
    `SELECT id, name, ptkp_status, base_salary, allowance, pension_contribution, bpjs_health, is_active,
            taxable, pph_start_date, prior_gross, prior_pph21
       FROM employees WHERE id = $1 AND company_id = $2`,
    [body.employeeId, ctx.companyId],
  );
  const employee = emp.rows[0];
  if (!employee || !employee.is_active) throw new LedgerError("Employee not found or inactive", 400);

  const startDate = employee.pph_start_date ? dateOnly(employee.pph_start_date) : null;
  const startPeriod = startDate ? startDate.slice(0, 7) : null;
  if (startPeriod && body.period < startPeriod) {
    throw new LedgerError(`period ${body.period} is before employee PPh 21 start month ${startPeriod}`, 400);
  }

  let bankRow: { id: string; account_id: string } | null = null;
  if (body.bankAccountId) {
    const bank = await db.query<{ id: string; account_id: string }>(
      `SELECT id, account_id FROM bank_accounts WHERE id = $1 AND company_id = $2`,
      [body.bankAccountId, ctx.companyId],
    );
    bankRow = bank.rows[0] ?? null;
    if (!bankRow) throw new LedgerError("Bank account not found", 400);
  }
  if (paymentMethod === "BANK" && !bankRow) throw new LedgerError("Bank account not found", 400);

  type ResolvedComponent = {
    component_id: string; code: string; name: string; type: string;
    amount: bigint; account_id: string | null; is_taxable: boolean;
  };
  const components: ResolvedComponent[] = [];
  const rawComponents = Array.isArray(body.components) ? body.components : [];
  for (const input of rawComponents) {
    if (!input || !input.componentId) throw new LedgerError("componentId required", 400);
    const cr = await db.query<{
      id: string; code: string; name: string; type: string; account_id: string | null;
      is_active: boolean; is_taxable: boolean;
    }>(
      `SELECT id, code, name, type, account_id, is_active, is_taxable
         FROM salary_components WHERE id = $1 AND company_id = $2`,
      [input.componentId, ctx.companyId],
    );
    const comp = cr.rows[0];
    if (!comp || !comp.is_active) throw new LedgerError("Salary component not found or inactive", 400);
    if (!COMPONENT_TYPES.includes(comp.type)) throw new LedgerError("Invalid component type", 400);
    const amount = nonNeg(input.amount, "component amount");
    if (amount <= 0n) throw new LedgerError("Component amount must be positive", 400);
    components.push({
      component_id: comp.id,
      code: comp.code,
      name: comp.name,
      type: comp.type,
      amount,
      account_id: comp.account_id,
      is_taxable: Boolean(comp.is_taxable),
    });
  }
  const hasComponents = components.length > 0;
  const earningTotal = components
    .filter((c) => c.type === "EARNING")
    .reduce((sum, c) => sum + c.amount, 0n);
  const taxableEarning = components
    .filter((c) => c.type === "EARNING" && c.is_taxable)
    .reduce((sum, c) => sum + c.amount, 0n);
  const componentDeductions = components
    .filter((c) => c.type === "DEDUCTION")
    .reduce((sum, c) => sum + c.amount, 0n);

  const month = body.period.slice(5, 7);
  // Default: Desember → TRUE_UP, THR/Bonus → INCREMENTAL (marginal), Regular → RATE.
  const calculation = body.calculation && body.calculation !== ""
    ? body.calculation
    : month === "12"
      ? "TRUE_UP"
      : kind !== "REGULAR"
        ? "INCREMENTAL"
        : "RATE";

  let gross = dec(employee.base_salary) + dec(employee.allowance);
  if (body.gross !== undefined && body.gross !== null && body.gross !== "") gross = dec(body.gross);
  if (hasComponents) gross = earningTotal;
  if (gross <= 0n) throw new LedgerError("Gross salary must be positive", 400);

  const pension = body.pensionContribution === undefined || body.pensionContribution === null || body.pensionContribution === ""
    ? dec(employee.pension_contribution)
    : nonNeg(body.pensionContribution, "pensionContribution");
  const bpjs = body.bpjsHealth === undefined || body.bpjsHealth === null || body.bpjsHealth === ""
    ? dec(employee.bpjs_health)
    : nonNeg(body.bpjsHealth, "bpjsHealth");
  const deductions = pension + bpjs + componentDeductions;
  if (deductions > gross) throw new LedgerError("Deductions exceed gross salary", 400);
  // Gaji kena PPh 21: hanya komponen EARNING yang kena pajak (default: seluruh bruto).
  const pphBase = hasComponents ? taxableEarning : gross;

  const priorGross = dec(employee.prior_gross);
  const priorPph21 = dec(employee.prior_pph21);
  let pph21: bigint;
  let pph21Info: Record<string, unknown>;
  if (!employee.taxable) {
    pph21 = 0n;
    pph21Info = { calculation, ptkpStatus: employee.ptkp_status, taxable: false };
  } else if (calculation === "TER") {
    const grossStr = fmt(pphBase);
    const taxRupiah = pph21Ter(grossStr, employee.ptkp_status);
    pph21 = BigInt(taxRupiah) * 10000n;
    pph21Info = {
      calculation: "TER",
      ptkpStatus: employee.ptkp_status,
      terCategory: terCategory(employee.ptkp_status),
      terRate: terRate(grossStr, employee.ptkp_status),
    };
  } else if (calculation === "ANNUAL") {
    // Karyawan baru di tengah tahun: bulan efektif dihitung dari bulan mulai PPh 21.
    const months = startPeriod && startPeriod.slice(0, 4) === body.period.slice(0, 4)
      ? 13 - Number(startPeriod.slice(5, 7))
      : 12;
    const annualGross = pphBase * BigInt(months) + priorGross;
    const annual = pph21Annual(fmt(annualGross), employee.ptkp_status, fmt(pension * BigInt(months)));
    const monthlyRupiah = BigInt(annual.tax) / BigInt(months);
    pph21 = monthlyRupiah * 10000n;
    pph21Info = {
      calculation: "ANNUAL",
      ptkpStatus: employee.ptkp_status,
      months,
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
    const annualGross = ytdGross + pphBase + priorGross;
    const annualPension = dec(ytd.rows[0].pension) + pension;
    const annual = pph21Annual(fmt(annualGross), employee.ptkp_status, fmt(annualPension));
    const annualTax = BigInt(annual.tax) * 10000n;
    pph21 = annualTax - ytdPph - priorPph21; // negative = refund of prior over-withholding
    pph21Info = {
      calculation: "TRUE_UP",
      ptkpStatus: employee.ptkp_status,
      annualGross: Number(fmt(annualGross)),
      pension: annual.pension,
      pkp: annual.pkp,
      annualTax: annual.tax,
      ytdWithheld: fmt(ytdPph),
      priorGross: fmt(priorGross),
      priorPph21: fmt(priorPph21),
      adjustment: fmt(pph21),
    };
  } else if (calculation === "INCREMENTAL") {
    // THR/Bonus: PPh 21 = selisih pajak setahun dengan vs tanpa tambahan (tarif marginal efektif).
    const year = body.period.slice(0, 4);
    const ytd = await db.query<{ gross: string; pph21: string; pension: string }>(
      `SELECT COALESCE(SUM(gross),0) AS gross, COALESCE(SUM(pph21),0) AS pph21,
              COALESCE(SUM(pension_contribution),0) AS pension
         FROM payrolls
        WHERE company_id = $1 AND employee_id = $2 AND period LIKE $3
          AND COALESCE(status, 'POSTED') <> 'VOID'`,
      [ctx.companyId, employee.id, `${year}-%`],
    );
    const baseGross = dec(ytd.rows[0].gross) + priorGross;
    const basePension = dec(ytd.rows[0].pension);
    const base = pph21Annual(fmt(baseGross), employee.ptkp_status, fmt(basePension));
    const withExtra = pph21Annual(fmt(baseGross + pphBase), employee.ptkp_status, fmt(basePension + pension));
    const marginalTax = withExtra.tax - base.tax;
    pph21 = BigInt(marginalTax) * 10000n;
    pph21Info = {
      calculation: "INCREMENTAL",
      kind,
      ptkpStatus: employee.ptkp_status,
      baseGross: Number(fmt(baseGross)),
      annualGross: Number(fmt(baseGross + pphBase)),
      baseAnnualTax: base.tax,
      annualTax: withExtra.tax,
      marginalTax,
      ytdWithheld: fmt(dec(ytd.rows[0].pph21)),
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
    pph21 = (pphBase * ratePct) / (100n * 10000n);
    pph21Info = { calculation: "RATE", ptkpStatus: employee.ptkp_status };
  }
  const net = gross - pph21 - deductions;

  const payPref = await getModulePreferenceValues(db, ctx.companyId, "payroll");
  const salaryAccount = (await findAccount(db, ctx.companyId, body.salaryAccountId, "Salary account"))
    ?? (await accountByCode(db, ctx.companyId, String(payPref.salaryExpenseAccount || "6100")));
  const taxAccount = (await findAccount(db, ctx.companyId, body.pph21AccountId, "PPh 21 account"))
    ?? (await accountByCode(db, ctx.companyId, String(payPref.pph21PayableAccount || "2200")));
  let deductionAcc: string | null = null;
  const getDeductionAcc = async (): Promise<string> => (deductionAcc ??= await deductionAccount(db, ctx.companyId, String(payPref.payrollDeductionAccount || "2210")));
  const lines: { accountId: string; debit?: string; credit?: string }[] = [];
  if (hasComponents) {
    const earningByAcc = new Map<string, bigint>();
    const deductionByAcc = new Map<string, bigint>();
    for (const c of components) {
      const acc = c.account_id ?? (c.type === "EARNING" ? salaryAccount : await getDeductionAcc());
      const bucket = c.type === "EARNING" ? earningByAcc : deductionByAcc;
      bucket.set(acc, (bucket.get(acc) ?? 0n) + c.amount);
    }
    for (const [acc, amount] of earningByAcc) lines.push({ accountId: acc, debit: fmt(amount) });
    for (const [acc, amount] of deductionByAcc) lines.push({ accountId: acc, credit: fmt(amount) });
  } else {
    lines.push({ accountId: salaryAccount, debit: fmt(gross) });
  }
  if (pph21 > 0n) lines.push({ accountId: taxAccount, credit: fmt(pph21) });
  else if (pph21 < 0n) lines.push({ accountId: taxAccount, debit: fmt(-pph21) });
  const payrollDeductions = pension + bpjs;
  if (payrollDeductions > 0n) {
    lines.push({ accountId: await getDeductionAcc(), credit: fmt(payrollDeductions) });
  }
  if (paymentMethod === "PAYABLE") {
    if (net <= 0n) throw new LedgerError("Payroll net must be positive for PAYABLE", 400);
    lines.push({ accountId: await payableAccount(db, ctx.companyId, String(payPref.payrollPayableAccount || "2211")), credit: fmt(net) });
  } else {
    if (net < 0n) throw new LedgerError("Net salary cannot be negative", 400);
    if (net > 0n) lines.push({ accountId: bankRow!.account_id, credit: fmt(net) });
  }

  const pph21Due = body.pph21DueDate ?? pphDueDate(body.period);
  if (!isValidDateStr(pph21Due)) throw new LedgerError("Invalid pph21DueDate", 400);

  const number = await nextNumber(db, ctx.companyId, "PRL", "payrolls", undefined, ctx.userId);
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
       (id, company_id, number, date, period, employee_id, gross, pph21, net, bank_account_id, journal_id, calculation, pph21_info, pension_contribution, bpjs_health, kind,
        salary_account_id, pph21_account_id, pph21_due_date, payment_method)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
    [
      id, ctx.companyId, number, body.date, body.period, employee.id,
      fmt(gross), fmt(pph21), fmt(net), bankRow?.id ?? null, journal.id, calculation, JSON.stringify(pph21Info),
      fmt(pension), fmt(bpjs), kind,
      salaryAccount, taxAccount, pph21Due, paymentMethod,
    ],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "POST", entity: "payroll", entityId: id, detail: { number, journal: journal.number } });
  const componentRows = [];
  for (const c of components) {
    const acc = c.account_id ?? (c.type === "EARNING" ? salaryAccount : await getDeductionAcc());
    const cid = randomUUID();
    await db.query(
      `INSERT INTO payroll_components (id, company_id, payroll_id, component_id, code, name, type, amount, account_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [cid, ctx.companyId, id, c.component_id, c.code, c.name, c.type, fmt(c.amount), acc],
    );
    componentRows.push({ id: cid, component_id: c.component_id, code: c.code, name: c.name, type: c.type, amount: fmt(c.amount), account_id: acc });
  }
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
    components: componentRows,
    bank_account_id: bankRow?.id ?? null,
    journal_id: journal.id,
    journal_number: journal.number,
    status: "POSTED",
    payment_method: paymentMethod,
    salary_account_id: salaryAccount,
    pph21_account_id: taxAccount,
    pph21_due_date: pph21Due,
    paid_date: null,
    payment_journal_id: null,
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
    bank_account_id: string | null; bank_name: string | null; journal_id: string; status: string;
    calculation: string; pph21_info: unknown; kind: string;
    salary_account_id: string | null; pph21_account_id: string | null;
    pph21_due_date: string | null; payment_method: string; paid_date: string | null; payment_journal_id: string | null;
  }>(
    `SELECT p.id, p.number, p.date, p.period, p.employee_id, e.name AS employee_name,
            e.ptkp_status, p.gross, p.pph21, p.pension_contribution, p.bpjs_health, p.net,
            p.bank_account_id, b.name AS bank_name, p.journal_id, p.status, p.calculation, p.pph21_info,
            p.kind, p.salary_account_id, p.pph21_account_id, p.pph21_due_date, p.payment_method,
            p.paid_date, p.payment_journal_id
       FROM payrolls p
       LEFT JOIN employees e ON e.id = p.employee_id
       LEFT JOIN bank_accounts b ON b.id = p.bank_account_id
      WHERE ${where.join(" AND ")}
      ORDER BY p.date DESC, p.number DESC`,
    params,
  );
  const payrollIds = r.rows.map((row) => row.id);
  const compMap = new Map<string, {
    id: string; component_id: string | null; code: string; name: string; type: string; amount: string; account_id: string | null;
  }[]>();
  if (payrollIds.length) {
    const comps = await db.query<{
      id: string; payroll_id: string; component_id: string | null; code: string; name: string;
      type: string; amount: string; account_id: string | null;
    }>(
      `SELECT id, payroll_id, component_id, code, name, type, amount, account_id
         FROM payroll_components
        WHERE company_id = $1 AND payroll_id = ANY($2::uuid[])
        ORDER BY created_at, name`,
      [companyId, payrollIds],
    );
    for (const c of comps.rows) {
      const list = compMap.get(c.payroll_id) ?? [];
      list.push({
        id: c.id,
        component_id: c.component_id,
        code: c.code,
        name: c.name,
        type: c.type,
        amount: fmt(dec(c.amount)),
        account_id: c.account_id,
      });
      compMap.set(c.payroll_id, list);
    }
  }
  return {
    data: r.rows.map((row) => ({
      ...row,
      date: String(row.date).slice(0, 10),
      pph21_due_date: row.pph21_due_date ? dateOnly(row.pph21_due_date) : null,
      paid_date: row.paid_date ? dateOnly(row.paid_date) : null,
      gross: fmt(dec(row.gross)),
      pph21: fmt(dec(row.pph21)),
      pension_contribution: fmt(dec(row.pension_contribution)),
      bpjs_health: fmt(dec(row.bpjs_health)),
      net: fmt(dec(row.net)),
      components: compMap.get(row.id) ?? [],
      pph21_info: typeof row.pph21_info === "string" ? JSON.parse(row.pph21_info) : row.pph21_info,
    })),
  };
}

export async function payPayroll(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { date?: string; bankAccountId?: string },
) {
  if (!body?.date || !body?.bankAccountId) throw new LedgerError("date and bankAccountId required", 400);
  if (!isValidDateStr(body.date)) throw new LedgerError("Invalid date", 400);
  const r = await db.query<{
    id: string; number: string; net: string; status: string; payment_method: string;
    paid_date: string | null; payment_journal_id: string | null;
  }>(
    `SELECT id, number, net, status, payment_method, paid_date, payment_journal_id
       FROM payrolls WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const row = r.rows[0];
  if (!row) throw new LedgerError("Payroll not found", 404);
  if (row.status === "VOID") throw new LedgerError("Payroll is void", 400);
  if (row.payment_method !== "PAYABLE") throw new LedgerError("Payroll is not payable", 400);
  if (row.payment_journal_id) throw new LedgerError("Payroll already paid", 400);
  const bank = await db.query<{ id: string; account_id: string }>(
    `SELECT id, account_id FROM bank_accounts WHERE id = $1 AND company_id = $2`,
    [body.bankAccountId, ctx.companyId],
  );
  const bankRow = bank.rows[0];
  if (!bankRow) throw new LedgerError("Bank account not found", 400);
  const net = dec(row.net);
  if (net <= 0n) throw new LedgerError("Nothing to pay", 400);
  const payPref = await getModulePreferenceValues(db, ctx.companyId, "payroll");
  const payableAcc = await payableAccount(db, ctx.companyId, String(payPref.payrollPayableAccount || "2211"));
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date: body.date,
    memo: `Pembayaran gaji ${row.number}`,
    source: "PRP",
    userId: ctx.userId,
    lines: [
      { accountId: payableAcc, debit: fmt(net) },
      { accountId: bankRow.account_id, credit: fmt(net) },
    ],
  });
  await db.query(
    `UPDATE payrolls SET payment_journal_id = $1, paid_date = $2, bank_account_id = $3
      WHERE id = $4 AND company_id = $5`,
    [journal.id, body.date, bankRow.id, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "POST", entity: "payroll_payment",
    entityId: id, detail: { number: row.number, journal: journal.number },
  });
  return {
    id,
    number: row.number,
    paid_date: body.date,
    bank_account_id: bankRow.id,
    payment_journal_id: journal.id,
    journal_number: journal.number,
    status: row.status,
  };
}

export async function voidPayroll(db: Queryable, ctx: { companyId: string; userId: string }, id: string) {
  const r = await db.query<{
    id: string; number: string; journal_id: string; status: string; payment_journal_id: string | null;
  }>(
    `SELECT id, number, journal_id, status, payment_journal_id FROM payrolls WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const row = r.rows[0];
  if (!row) throw new LedgerError("Payroll not found", 404);
  if (row.status === "VOID") throw new LedgerError("Payroll already void", 400);
  const rev = await reverseJournal(db, ctx.companyId, row.journal_id, { userId: ctx.userId, memo: `Reversal of payroll ${row.number}` });
  let payRevNumber: string | null = null;
  if (row.payment_journal_id) {
    const payRev = await reverseJournal(db, ctx.companyId, row.payment_journal_id, {
      userId: ctx.userId,
      memo: `Reversal of payroll payment ${row.number}`,
    });
    payRevNumber = payRev.number;
  }
  await db.query(`UPDATE payrolls SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "VOID", entity: "payroll", entityId: id, detail: { number: row.number, reversal: rev.number, payment_reversal: payRevNumber } });
  return {
    id,
    number: row.number,
    status: "VOID",
    reversal_number: rev.number,
    ...(payRevNumber ? { payment_reversal_number: payRevNumber } : {}),
  };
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

function requireYear(value?: string): string {
  if (!value || !/^\d{4}$/.test(value)) throw new LedgerError("year required (YYYY)", 400);
  return value;
}

function requirePeriod(value?: string): string {
  if (!value || !/^\d{4}-\d{2}$/.test(value)) throw new LedgerError("period required (YYYY-MM)", 400);
  return value;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// F72: Rincian Gaji per Tahun — baris per payroll + rekap per karyawan.
export async function payrollYearly(db: Queryable, companyId: string, year?: string) {
  const y = requireYear(year);
  const r = await db.query<{
    id: string; number: string; date: string; period: string; employee_id: string;
    employee_name: string | null; position: string | null; gross: string; pph21: string;
    pension_contribution: string; bpjs_health: string; net: string;
  }>(
    `SELECT p.id, p.number, p.date, p.period, p.employee_id, e.name AS employee_name, e.position,
            p.gross, p.pph21, p.pension_contribution, p.bpjs_health, p.net
       FROM payrolls p
       LEFT JOIN employees e ON e.id = p.employee_id
      WHERE p.company_id = $1 AND p.period LIKE $2 AND p.status = 'POSTED'
      ORDER BY e.name, p.period, p.date, p.number`,
    [companyId, `${y}-%`],
  );
  let totalGross = 0n;
  let totalPph = 0n;
  let totalPension = 0n;
  let totalBpjs = 0n;
  let totalNet = 0n;
  const byEmp = new Map<string, {
    employee_id: string; employee_name: string | null; position: string | null;
    periods: Set<string>; gross: bigint; pph21: bigint; pension: bigint; bpjs: bigint; net: bigint;
  }>();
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
    const acc = byEmp.get(row.employee_id) ?? {
      employee_id: row.employee_id, employee_name: row.employee_name, position: row.position,
      periods: new Set<string>(), gross: 0n, pph21: 0n, pension: 0n, bpjs: 0n, net: 0n,
    };
    acc.periods.add(row.period);
    acc.gross += g;
    acc.pph21 += t;
    acc.pension += pn;
    acc.bpjs += bp;
    acc.net += n;
    byEmp.set(row.employee_id, acc);
    return {
      id: row.id,
      number: row.number,
      date: dateOnly(row.date),
      period: row.period,
      employee_id: row.employee_id,
      employee_name: row.employee_name,
      position: row.position,
      gross: fmt(g),
      pph21: fmt(t),
      pension_contribution: fmt(pn),
      bpjs_health: fmt(bp),
      net: fmt(n),
    };
  });
  return {
    year: y,
    total_gross: fmt(totalGross),
    total_pph21: fmt(totalPph),
    total_pension: fmt(totalPension),
    total_bpjs: fmt(totalBpjs),
    total_net: fmt(totalNet),
    employees: Array.from(byEmp.values()).map((e) => ({
      employee_id: e.employee_id,
      employee_name: e.employee_name,
      position: e.position,
      months: e.periods.size,
      gross: fmt(e.gross),
      pph21: fmt(e.pph21),
      pension_contribution: fmt(e.pension),
      bpjs_health: fmt(e.bpjs),
      net: fmt(e.net),
    })),
    rows,
  };
}

// F72: Porsi Gaji Karyawan — komposisi bruto tiap karyawan dalam satu periode.
export async function payrollProportion(db: Queryable, companyId: string, period?: string) {
  const p = requirePeriod(period);
  const r = await db.query<{ employee_id: string; employee_name: string | null; gross: string }>(
    `SELECT p.employee_id, e.name AS employee_name, COALESCE(SUM(p.gross), 0) AS gross
       FROM payrolls p
       LEFT JOIN employees e ON e.id = p.employee_id
      WHERE p.company_id = $1 AND p.period = $2 AND p.status = 'POSTED'
      GROUP BY p.employee_id, e.name
      ORDER BY gross DESC, e.name`,
    [companyId, p],
  );
  const parsed = r.rows.map((row) => ({ row, gross: dec(row.gross) }));
  let totalGross = 0n;
  for (const x of parsed) totalGross += x.gross;
  return {
    period: p,
    total_gross: fmt(totalGross),
    rows: parsed.map(({ row, gross }) => ({
      employee_id: row.employee_id,
      employee_name: row.employee_name,
      gross: fmt(gross),
      // porsi dalam persen skala 4 desimal, mis. 60.0000 = 60%
      proportion: fmt(totalGross > 0n ? (gross * 1000000n + totalGross / 2n) / totalGross : 0n),
    })),
  };
}

// F72: Slip gaji — data payroll + identitas karyawan + komponen.
export async function payrollSlip(db: Queryable, companyId: string, id: string) {
  if (!UUID_RE.test(id)) throw new LedgerError("Payroll not found", 404);
  const r = await db.query<{
    id: string; number: string; date: string; period: string; kind: string; calculation: string;
    gross: string; pph21: string; pension_contribution: string; bpjs_health: string; net: string;
    status: string; payment_method: string; paid_date: string | null; pph21_due_date: string | null;
    pph21_info: unknown; employee_id: string | null; employee_name: string | null; npwp: string | null;
    position: string | null; ptkp_status: string | null; bank_name: string | null;
    bank_account_number: string | null; bank_account_name: string | null; payment_bank_name: string | null;
  }>(
    `SELECT p.id, p.number, p.date, p.period, p.kind, p.calculation,
            p.gross, p.pph21, p.pension_contribution, p.bpjs_health, p.net,
            p.status, p.payment_method, p.paid_date, p.pph21_due_date, p.pph21_info,
            e.id AS employee_id, e.name AS employee_name, e.npwp, e.position, e.ptkp_status,
            e.bank_name, e.bank_account_number, e.bank_account_name,
            b.name AS payment_bank_name
       FROM payrolls p
       LEFT JOIN employees e ON e.id = p.employee_id
       LEFT JOIN bank_accounts b ON b.id = p.bank_account_id
      WHERE p.id = $1 AND p.company_id = $2`,
    [id, companyId],
  );
  const row = r.rows[0];
  if (!row) throw new LedgerError("Payroll not found", 404);
  const comps = await db.query<{ code: string; name: string; type: string; amount: string }>(
    `SELECT code, name, type, amount FROM payroll_components
      WHERE company_id = $1 AND payroll_id = $2
      ORDER BY created_at, name`,
    [companyId, id],
  );
  return {
    id: row.id,
    number: row.number,
    date: dateOnly(row.date),
    period: row.period,
    kind: row.kind,
    calculation: row.calculation,
    status: row.status,
    payment_method: row.payment_method,
    paid_date: row.paid_date ? dateOnly(row.paid_date) : null,
    pph21_due_date: row.pph21_due_date ? dateOnly(row.pph21_due_date) : null,
    pph21_info: typeof row.pph21_info === "string" ? JSON.parse(row.pph21_info) : row.pph21_info,
    employee: {
      id: row.employee_id,
      name: row.employee_name,
      npwp: row.npwp,
      position: row.position,
      ptkp_status: row.ptkp_status,
      bank_name: row.bank_name,
      bank_account_number: row.bank_account_number,
      bank_account_name: row.bank_account_name,
    },
    payment_bank_name: row.payment_bank_name,
    gross: fmt(dec(row.gross)),
    pph21: fmt(dec(row.pph21)),
    pension_contribution: fmt(dec(row.pension_contribution)),
    bpjs_health: fmt(dec(row.bpjs_health)),
    net: fmt(dec(row.net)),
    components: comps.rows.map((c) => ({
      code: c.code,
      name: c.name,
      type: c.type,
      amount: fmt(dec(c.amount)),
    })),
  };
}

export async function payrollYearlyCsv(db: Queryable, companyId: string, year?: string) {
  const rep = await payrollYearly(db, companyId, year);
  return {
    filename: `payroll-yearly-${rep.year}.csv`,
    header: ["Tahun", "Periode", "No Payroll", "Tanggal", "Karyawan", "Jabatan", "Bruto", "PPh 21", "Iuran Pensiun", "BPJS Kesehatan", "Neto"],
    rows: rep.rows.map((row) => [
      rep.year, row.period, row.number, row.date, row.employee_name ?? "", row.position ?? "",
      row.gross, row.pph21, row.pension_contribution, row.bpjs_health, row.net,
    ]),
  };
}

export async function payrollProportionCsv(db: Queryable, companyId: string, period?: string) {
  const rep = await payrollProportion(db, companyId, period);
  return {
    filename: `payroll-proportion-${rep.period}.csv`,
    header: ["Periode", "Karyawan", "Bruto", "Porsi (%)"],
    rows: rep.rows.map((row) => [rep.period, row.employee_name ?? "", row.gross, row.proportion]),
  };
}

export async function payrollSlipCsv(db: Queryable, companyId: string, id: string) {
  const slip = await payrollSlip(db, companyId, id);
  const rows: string[][] = slip.components.map((c) => [c.type, c.code, c.name, c.amount]);
  rows.push(["TOTAL", "", "Bruto", slip.gross]);
  rows.push(["TOTAL", "", "PPh 21", slip.pph21]);
  rows.push(["TOTAL", "", "Iuran Pensiun", slip.pension_contribution]);
  rows.push(["TOTAL", "", "BPJS Kesehatan", slip.bpjs_health]);
  rows.push(["TOTAL", "", "Neto", slip.net]);
  return {
    filename: `slip-gaji-${slip.number}.csv`,
    header: ["Jenis", "Kode", "Komponen", "Nilai"],
    rows,
  };
}
