// Folha em Utah: prazos do imposto estadual retido (Tax Commission, TAP), relatório trimestral do seguro-desemprego (DWS)
// e aviso de contratação (New Hire Registry). Mesma regra de ouro da folha: o Fluxo calcula, gera e lembra; quem envia e
// paga é a empresa, nos sites do estado. "Marcar como feito" só registra (e, se pedir, dá baixa do imposto nos livros).
//
// Fontes (lidas em 06/12/2026):
//  - Pub. 14 (Rev. 04/26), "Due Dates": retido < US$ 1.000 por mês → declaração e pagamento trimestrais (último dia do mês
//    seguinte ao trimestre); US$ 1.000 ou mais por mês → declaração trimestral e pagamento mensal (último dia do mês seguinte).
//    Data em fim de semana ou feriado passa para o próximo dia útil. A conciliação anual vai junto com o 4º trimestre (31/jan),
//    com os W-2. Declaração sem imposto também é obrigatória.
//  - DWS: relatório trimestral de salários e contribuição (Form 3 + lista de salários) até o último dia do mês seguinte ao trimestre.
//  - New Hire Registry: todo contratado ou recontratado em até 20 dias do 1º dia de trabalho; 7 dados: nome, endereço, SSN e data
//    de contratação do funcionário; nome, endereço e EIN da empresa (data de nascimento é opcional).
import { all, get, run, insert, getSetting, setSetting } from './db.js';
import { HttpError, today, isDate, addDays } from './accounting.js';
import { rollForward } from './payrollDeposits.js';
import { quarterRange, employerSettings } from './payrollForms.js';
import { utahUiBase, workStateOf, UTAH } from './stateTax.js';
import * as taxid from './taxid.js';
import * as pay from './payroll.js';

const bad = (m) => new HttpError(400, m);
const p2 = (n) => String(n).padStart(2, '0');
const lastDayOfNextMonth = (y, m) => { let yy = y, mm = m + 1; if (mm > 12) { mm = 1; yy += 1; } const d = new Date(Date.UTC(yy, mm, 0)).getUTCDate(); return rollForward(`${yy}-${p2(mm)}-${p2(d)}`); };
export const MONTHLY_LIMIT = 100_000; // US$ 1.000 retido no mês
export const NEW_HIRE_DAYS = 20;

/** Linhas finalizadas de funcionários de Utah no período (com o detalhe do cálculo). */
function utLines(from, to) {
  return all(`SELECT l.employee_id, l.gross, l.details, r.pay_date, e.name, e.tax_id FROM pay_run_lines l JOIN pay_runs r ON r.id=l.run_id JOIN employees e ON e.id=l.employee_id
    WHERE r.status='final' AND r.pay_date>=? AND r.pay_date<=? ORDER BY r.pay_date, l.id`, from, to)
    .map((l) => ({ ...l, details: JSON.parse(l.details) }))
    .filter((l) => (l.details.state || workStateOf(get('SELECT work_state FROM employees WHERE id=?', l.employee_id))) === 'UT');
}
const sitOf = (l) => l.details.ee.filter((x) => x.code === 'sit').reduce((s, x) => s + x.amount, 0);
const filing = (kind, period) => get('SELECT id, amount, done_date, confirmation, by_name FROM state_filings WHERE kind=? AND period=?', kind, period) || null;

/** 1º mês do ano em que a empresa tem obrigação em Utah: a 1ª folha de Utah ou a contratação mais antiga de quem trabalha em Utah. 13 = nenhuma. */
export function utahStartMonth(year) {
  const y = String(year);
  const first = utLines(`${y}-01-01`, `${y}-12-31`)[0];
  const hires = all('SELECT hire_date, work_state FROM employees WHERE hire_date<=?', `${y}-12-31`).filter((e) => workStateOf(e) === 'UT').map((e) => e.hire_date).sort();
  const months = [];
  if (first) months.push(Number(first.pay_date.slice(5, 7)));
  if (hires.length) months.push(hires[0] < `${y}-01-01` ? 1 : Number(hires[0].slice(5, 7)));
  return months.length ? Math.min(...months) : 13;
}
export const isUtahEmployer = () => String(getSetting('employer_state', '')).toUpperCase() === 'UT';
export function utahSettings() {
  return { wh_frequency: getSetting('ut_wh_frequency', 'auto'), wh_account: getSetting('employer_state_id', ''), ui_account: getSetting('ut_ui_account', ''),
    suta_rate: Number(getSetting('payroll_suta_rate', 0)), suta_base_override: Number(getSetting('payroll_suta_base', 0)) };
}
export function saveUtahSettings(b) {
  if (b.wh_frequency !== undefined && !['auto', 'monthly', 'quarterly'].includes(b.wh_frequency)) throw bad('Invalid filing frequency');
  if (b.wh_account !== undefined && b.wh_account && !/^[0-9A-Za-z-]{6,20}$/.test(String(b.wh_account).trim())) throw bad('Invalid Utah withholding account number');
  if (b.ui_account !== undefined && b.ui_account && !/^[0-9A-Za-z-]{4,20}$/.test(String(b.ui_account).trim())) throw bad('Invalid Utah unemployment account number');
  if (b.suta_rate !== undefined) { const r = Number(b.suta_rate); if (!(r >= 0 && r <= 10)) throw bad('The unemployment rate must be between 0% and 10%'); setSetting('payroll_suta_rate', String(r)); }
  if (b.wh_frequency !== undefined) setSetting('ut_wh_frequency', b.wh_frequency);
  if (b.wh_account !== undefined) setSetting('employer_state_id', String(b.wh_account).trim().toUpperCase());
  if (b.ui_account !== undefined) setSetting('ut_ui_account', String(b.ui_account).trim());
  return utahSettings();
}

/* ------------------------------------ imposto estadual retido (TAP) ------------------------------------ */
/** Prazos de Utah do ano: pagamentos mensais (se for o caso) e as declarações trimestrais (a do 4º vai com a conciliação e os W-2). */
export function utahWithholding(year, t = today()) {
  const y = Number(year);
  const lines = utLines(`${y}-01-01`, `${y}-12-31`);
  const byMonth = Array(12).fill(0);
  for (const l of lines) byMonth[Number(l.pay_date.slice(5, 7)) - 1] += sitOf(l);
  const setting = getSetting('ut_wh_frequency', 'auto');
  const monthly = setting === 'monthly' || (setting === 'auto' && byMonth.some((v) => v >= MONTHLY_LIMIT));
  const firstMonth = utahStartMonth(y);
  const nowQ = t.slice(0, 4) > String(y) ? 4 : t.slice(0, 4) < String(y) ? 0 : Math.ceil(Number(t.slice(5, 7)) / 3);
  const items = [];
  for (let q = Math.ceil(firstMonth / 3); q <= nowQ && q <= 4; q++) {
    const months = [q * 3 - 2, q * 3 - 1, q * 3];
    if (monthly) for (const m of months) {
      if (m < firstMonth || `${y}-${p2(m)}` > t.slice(0, 7)) continue;
      const period = `${y}-${p2(m)}`;
      items.push({ kind: 'ut_wh_pay', period, amount: byMonth[m - 1], due: lastDayOfNextMonth(y, m), done: filing('ut_wh_pay', period) });
    }
    const period = `${y}-Q${q}`;
    items.push({ kind: 'ut_wh', period, amount: months.reduce((s, m) => s + byMonth[m - 1], 0), due: lastDayOfNextMonth(y, q * 3), payWithReturn: !monthly, reconciliation: q === 4, done: filing('ut_wh', period) });
  }
  return { year: y, frequency: monthly ? 'monthly' : 'quarterly', setting, byMonth, total: byMonth.reduce((a, b) => a + b, 0), items, table: UTAH.source };
}

/* ------------------------------------ seguro-desemprego (DWS) ------------------------------------ */
/** Lista de salários do trimestre por funcionário (total, excedente acima do teto do ano e tributável) e a contribuição. */
export function dwsQuarter(year, q) {
  const y = Number(year), qq = Number(q);
  if (!(qq >= 1 && qq <= 4)) throw bad('Invalid quarter');
  const [from, to] = quarterRange(y, qq);
  const base = Number(getSetting('payroll_suta_base', 0)) ? Math.round(Number(getSetting('payroll_suta_base', 0)) * 100) : utahUiBase(y);
  const rate = Number(getSetting('payroll_suta_rate', 0));
  const before = {}; // salário do ano antes do trimestre, por funcionário
  for (const l of utLines(`${y}-01-01`, to)) {
    if (l.pay_date >= from) continue;
    before[l.employee_id] = (before[l.employee_id] || 0) + l.gross;
  }
  const rows = new Map();
  for (const l of utLines(from, to)) {
    const r = rows.get(l.employee_id) || { employee_id: l.employee_id, name: l.name, tax_id: l.tax_id, total: 0, excess: 0, taxable: 0, contribution: 0 };
    const cum = before[l.employee_id] || 0;
    const taxable = Math.min(l.gross, Math.max(0, base - cum));
    before[l.employee_id] = cum + l.gross;
    r.total += l.gross; r.taxable += taxable; r.excess += l.gross - taxable;
    r.contribution += l.details.er.filter((x) => x.code === 'suta').reduce((s, x) => s + x.amount, 0);
    rows.set(l.employee_id, r);
  }
  const list = [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));
  const sum = (k) => list.reduce((s, r) => s + r[k], 0);
  const period = `${y}-Q${qq}`;
  return { year: y, quarter: qq, period, from, to, base, rate, due: lastDayOfNextMonth(y, qq * 3), employees: list.length,
    totals: { total: sum('total'), excess: sum('excess'), taxable: sum('taxable'), contribution: sum('contribution') }, rows: list, done: filing('ut_ui', period) };
}
const csvCell = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
function splitFullName(full) {
  const p = String(full || '').trim().split(/\s+/);
  if (p.length === 1) return { first: p[0], middle: '', last: '' };
  return { first: p[0], middle: p.length > 2 ? p.slice(1, -1).join(' ') : '', last: p[p.length - 1] };
}
/** Planilha da lista de salários (SSN completo: só para o dono). A DWS recebe pelo site; confira o modelo de envio deles. */
export function dwsCsv(year, q) {
  const d = dwsQuarter(year, q);
  if (!d.rows.length) throw bad('No Utah payroll in this quarter');
  const missing = d.rows.filter((r) => String(taxid.open(r.tax_id) || '').replace(/\D/g, '').length !== 9).map((r) => r.name);
  if (missing.length) throw bad(`Missing SSN for: ${missing.join(', ')}`);
  const head = ['SSN', 'Last Name', 'First Name', 'Middle Name', 'Total Wages', 'Excess Wages', 'Taxable Wages'];
  const usd = (c) => (c / 100).toFixed(2);
  const lines = d.rows.map((r) => { const n = splitFullName(r.name); return [String(taxid.open(r.tax_id)).replace(/\D/g, ''), n.last, n.first, n.middle, usd(r.total), usd(r.excess), usd(r.taxable)].map(csvCell).join(','); });
  return { text: [head.join(','), ...lines].join('\r\n') + '\r\n', totals: { employees: d.employees, ...d.totals, rate: d.rate } };
}

/* ------------------------------------ aviso de contratação ------------------------------------ */
/** Contratados que ainda não foram avisados ao estado (ativos, contratados nos últimos 365 dias). */
export function newHires(t = today()) {
  const er = employerSettings();
  const employerMissing = [!er.employer_name && 'Employer name', !(er.employer_address && er.employer_city && er.employer_zip) && 'Employer address', String(er.employer_ein || '').replace(/\D/g, '').length !== 9 && 'Employer EIN'].filter(Boolean);
  const rows = all(`SELECT id, name, address, city, state, zip, tax_id, hire_date, birth_date, new_hire_reported_at, work_state FROM employees WHERE active=1 AND hire_date>=? ORDER BY hire_date DESC`, addDays(t, -365))
    .filter((e) => workStateOf(e) === 'UT')
    .map((e) => {
      const deadline = addDays(e.hire_date, NEW_HIRE_DAYS);
      const missing = [!(e.address && e.city && e.zip) && 'Address', !taxid.open(e.tax_id) && 'SSN'].filter(Boolean);
      return { id: e.id, name: e.name, hire_date: e.hire_date, deadline, late: !e.new_hire_reported_at && deadline < t, reported_at: e.new_hire_reported_at || null,
        address: [e.address, e.city, e.state, e.zip].filter(Boolean).join(', '), ssn: taxid.mask(e.tax_id) || '', missing };
    });
  return { employer: { name: er.employer_name, address: [er.employer_address, er.employer_city, er.employer_state, er.employer_zip].filter(Boolean).join(', '), ein_ok: !employerMissing.includes('Employer EIN') }, employerMissing,
    rows, pending: rows.filter((r) => !r.reported_at).length, late: rows.filter((r) => r.late).length };
}
export function markNewHire(employeeId, date, done = true) {
  const e = get('SELECT id FROM employees WHERE id=?', employeeId);
  if (!e) throw new HttpError(404, 'Employee not found');
  if (done && !isDate(date)) throw bad('Invalid date');
  run('UPDATE employees SET new_hire_reported_at=? WHERE id=?', done ? date : null, employeeId);
  return newHires();
}

/* ------------------------------------ marcar como feito ------------------------------------ */
const KINDS = ['ut_wh', 'ut_wh_pay', 'ut_ui'];
/** Registra que a declaração/pagamento foi feito no site do estado. Com `account_id`, também dá baixa do imposto nos livros. */
export function markFiled({ kind, period, done_date, confirmation = '', account_id = null, amount = 0 }, user) {
  if (!KINDS.includes(kind)) throw bad('Unknown filing');
  if (!/^\d{4}-(Q[1-4]|0[1-9]|1[0-2])$/.test(String(period || ''))) throw bad('Invalid period');
  if (!isDate(done_date)) throw bad('Invalid date');
  if (filing(kind, period)) throw new HttpError(409, 'Already marked as done');
  let remittance_id = null;
  const amt = Math.max(0, Math.round(Number(amount) || 0));
  if (account_id && amt > 0) {
    const comp = kind === 'ut_ui' ? 'suta' : 'sit';
    const open = pay.liabilities().find((l) => l.component === comp)?.outstanding || 0;
    const r = pay.remit({ items: [{ component: comp, amount: Math.min(amt, open) }], date: done_date, account_id, memo: `Utah ${kind === 'ut_ui' ? 'unemployment' : 'withholding'} ${period}` }, user);
    remittance_id = r.ids[0];
  }
  insert('INSERT INTO state_filings(kind,period,amount,done_date,confirmation,remittance_id,by_name) VALUES(?,?,?,?,?,?,?)', kind, period, amt, done_date, String(confirmation).slice(0, 80), remittance_id, user?.name || '');
  return filing(kind, period);
}
export function unmarkFiled(kind, period) {
  const f = filing(kind, period);
  if (!f) throw new HttpError(404, 'Not found');
  const row = get('SELECT remittance_id FROM state_filings WHERE id=?', f.id);
  if (row.remittance_id) throw bad('This one also recorded the tax payment in your books. Delete that payment in Payroll > Taxes owed first.');
  run('DELETE FROM state_filings WHERE id=?', f.id);
}

/** Tudo de Utah numa chamada (tela "Utah"). */
export function overview(year, t = today()) {
  const y = Number(year);
  const nowQ = String(y) < t.slice(0, 4) ? 4 : Math.max(1, Math.ceil(Number(t.slice(5, 7)) / 3));
  const quarters = [];
  const startQ = Math.ceil(utahStartMonth(y) / 3);
  for (let q = 1; q <= nowQ; q++) { const d = dwsQuarter(y, q); if (d.rows.length || q >= startQ) quarters.push({ ...d, rows: d.rows.map(({ tax_id, ...r }) => ({ ...r, ssn: taxid.mask(tax_id) || '' })) }); }
  return { utahEmployer: isUtahEmployer(), settings: utahSettings(), withholding: utahWithholding(y, t), ui: quarters, newHires: newHires(t), uiBase: utahUiBase(y), table: UTAH.source };
}

/** O que está vencendo ou atrasado (para o Assistente e os avisos). */
export function dueItems(t = today()) {
  const y = Number(t.slice(0, 4));
  const out = [];
  for (const yy of [y - 1, y]) {
    for (const it of utahWithholding(yy, t).items) if (!it.done && it.due <= addDays(t, 31)) out.push({ ...it, area: 'wh' });
    for (let q = 1; q <= 4; q++) {
      const [, qEnd] = quarterRange(yy, q);
      if (qEnd >= t) continue;
      const d = dwsQuarter(yy, q);
      if (!d.done && (d.rows.length || q >= Math.ceil(utahStartMonth(yy) / 3)) && d.due >= addDays(t, -400)) out.push({ kind: 'ut_ui', period: d.period, amount: d.totals.contribution, due: d.due, area: 'ui' });
    }
  }
  return out;
}
