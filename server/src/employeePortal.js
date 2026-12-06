// Portal do funcionário (link pessoal, sem senha, como o do Clockline): holerites, W-4 preenchido e assinado pelo próprio
// funcionário, endereço, saldo e pedidos de férias. O link pode ser trocado ou cancelado pelo dono a qualquer hora.
// O funcionário nunca vê dados de outra pessoa, número de conta bancária nem o SSN completo.
import crypto from 'node:crypto';
import { all, get, run, insert, getSetting } from './db.js';
import { HttpError, isDate, today } from './accounting.js';
import * as taxid from './taxid.js';

const bad = (m) => new HttpError(400, m);
const sha = (x) => crypto.createHash('sha256').update(String(x)).digest('hex');
const cents = (v) => Math.round(Number(v || 0) * 100);

/** Cria (ou troca) o link do funcionário. Devolve o código cru uma vez; só o resumo fica gravado. */
export function createLink(employeeId) {
  const e = get('SELECT id, active FROM employees WHERE id=?', employeeId);
  if (!e) throw new HttpError(404, 'Employee not found');
  if (!e.active) throw bad('This employee is inactive');
  const raw = crypto.randomBytes(24).toString('hex');
  run('UPDATE employees SET portal_token=?, portal_created_at=CURRENT_TIMESTAMP WHERE id=?', sha(raw), employeeId);
  return raw;
}
export function revokeLink(employeeId) { run("UPDATE employees SET portal_token='', portal_created_at=NULL WHERE id=?", employeeId); }
export function employeeByToken(raw) {
  if (!/^[a-f0-9]{48}$/.test(String(raw || ''))) return null;
  return get("SELECT * FROM employees WHERE portal_token=? AND portal_token<>'' AND active=1", sha(raw)) || null;
}

const sumCodes = (list, codes) => list.filter((x) => codes.includes(x.code)).reduce((s, x) => s + x.amount, 0);
const TAX_LABEL = { fit: 'Federal income tax', ss_ee: 'Social Security', med_ee: 'Medicare', addmed_ee: 'Additional Medicare', sit: 'State income tax' };
function stubLines(employeeId) {
  return all(`SELECT l.run_id, l.gross, l.net, l.hours, l.overtime_hours, l.bonus, l.other_earnings, l.pretax_deduction, l.other_deduction, l.details, r.pay_date, r.period_start, r.period_end, r.type
    FROM pay_run_lines l JOIN pay_runs r ON r.id=l.run_id WHERE l.employee_id=? AND r.status='final' ORDER BY r.pay_date DESC, r.id DESC`, employeeId).map((l) => ({ ...l, details: JSON.parse(l.details) }));
}
const w4Of = (e) => ({ status: e.filing_status === 'married' ? 'married' : e.w4_head_of_household ? 'head' : 'single', multiple_jobs: !!e.w4_multiple_jobs, credits: e.credits, other_income: e.w4_other_income,
  deductions: e.w4_deductions, extra_withholding: e.extra_withholding, signed_at: e.w4_signed_at || null, signed_name: e.w4_signed_name || '' });

/** O que o funcionário vê ao abrir o link. */
export function portalData(e) {
  const stubs = stubLines(e.id);
  const year = today().slice(0, 4);
  const ytd = stubs.filter((s) => s.pay_date.startsWith(year));
  return {
    company: getSetting('company_name', ''), employee: { name: e.name, position: e.position, email: e.email, hire_date: e.hire_date, address: e.address, city: e.city, state: e.state, zip: e.zip, birth_date: e.birth_date || '', ssn: taxid.mask(e.tax_id) || '' },
    ytd: { year, gross: ytd.reduce((s, l) => s + l.gross, 0), net: ytd.reduce((s, l) => s + l.net, 0), taxes: ytd.reduce((s, l) => s + sumCodes(l.details.ee, Object.keys(TAX_LABEL)), 0) },
    stubs: stubs.slice(0, 60).map((l) => ({ run_id: l.run_id, pay_date: l.pay_date, period_start: l.period_start, period_end: l.period_end, gross: l.gross, net: l.net })),
    w4: w4Of(e), pto: { balance: Number(e.pto_balance || 0), accrual: Number(e.pto_accrual || 0), requests: all('SELECT id, start_date, end_date, hours, note, status, decided_at FROM pto_requests WHERE employee_id=? ORDER BY id DESC LIMIT 50', e.id) },
  };
}

/** Holerite de uma folha (com o acumulado do ano até aquela data). */
export function paystub(e, runId) {
  const all_ = stubLines(e.id);
  const l = all_.find((x) => x.run_id === Number(runId));
  if (!l) throw new HttpError(404, 'Pay stub not found');
  const ytdRows = all_.filter((x) => x.pay_date.slice(0, 4) === l.pay_date.slice(0, 4) && x.pay_date <= l.pay_date);
  const ytdTax = (code) => ytdRows.reduce((s, x) => s + sumCodes(x.details.ee, [code]), 0);
  const d = l.details;
  return {
    company: getSetting('company_name', ''), employee: e.name, pay_date: l.pay_date, period_start: l.period_start, period_end: l.period_end, type: l.type,
    earnings: [['Regular', d.regular, l.hours], ['Overtime', d.overtime, l.overtime_hours], ['Bonus', l.bonus], ['Other earnings', l.other_earnings]].filter(([, v]) => v).map(([label, amount, hours]) => ({ label, amount, hours: hours || null })),
    taxes: Object.keys(TAX_LABEL).map((code) => ({ code, label: TAX_LABEL[code], amount: sumCodes(d.ee, [code]), ytd: ytdTax(code) })).filter((x) => x.amount || x.ytd),
    pretax: l.pretax_deduction, deduction: l.other_deduction, deduction_label: d.deduction_label || '', gross: l.gross, net: l.net,
    ytd: { gross: ytdRows.reduce((s, x) => s + x.gross, 0), net: ytdRows.reduce((s, x) => s + x.net, 0) }, pto_accrued: Number(l.pto_accrued || 0),
  };
}

/** W-4 preenchido pelo funcionário (passos 1c, 2, 3, 4a, 4b, 4c e assinatura). Vale para as próximas folhas. */
export function submitW4(e, b) {
  if (!['single', 'married', 'head'].includes(b?.status)) throw bad('Choose your filing status');
  const name = String(b.signature || '').trim();
  if (name.length < 3) throw bad('Type your full name to sign');
  if (b.certify !== true) throw bad('Confirm the statement before signing');
  const n = (v, max) => { const c = cents(v); if (!(c >= 0 && c <= max)) throw bad('Check the amounts'); return c; };
  const credits = n(b.credits, 10_000_000), other = n(b.other_income, 100_000_000), ded = n(b.deductions, 100_000_000), extra = n(b.extra_withholding, 1_000_000);
  run(`UPDATE employees SET filing_status=?, w4_head_of_household=?, w4_multiple_jobs=?, credits=?, w4_other_income=?, w4_deductions=?, extra_withholding=?, w4_signed_at=CURRENT_TIMESTAMP, w4_signed_name=? WHERE id=?`,
    b.status === 'married' ? 'married' : 'single', b.status === 'head' ? 1 : 0, b.multiple_jobs ? 1 : 0, credits, other, ded, extra, name.slice(0, 120), e.id);
  insert('INSERT INTO audit_log(user_id,user_name,action,entity,entity_id,detail) VALUES(?,?,?,?,?,?)', null, `${e.name} (employee portal)`, 'sign', 'w4', e.id, `W-4 ${b.status}${b.multiple_jobs ? ' step2' : ''}`);
  return w4Of(get('SELECT * FROM employees WHERE id=?', e.id));
}

/** Endereço e data de nascimento (o endereço vai no W-2 e no aviso de contratação). */
export function updateContact(e, b) {
  const st = String(b.state ?? e.state ?? '').trim().toUpperCase(), zip = String(b.zip ?? e.zip ?? '').trim();
  if (st && !/^[A-Z]{2}$/.test(st)) throw bad('State must be the 2-letter abbreviation');
  if (zip && !/^\d{5}(-?\d{4})?$/.test(zip)) throw bad('Invalid ZIP code');
  if (b.birth_date && !isDate(b.birth_date)) throw bad('Invalid date');
  run('UPDATE employees SET address=?, city=?, state=?, zip=?, birth_date=? WHERE id=?', String(b.address ?? e.address).trim().slice(0, 120), String(b.city ?? e.city).trim().slice(0, 60), st, zip, b.birth_date ?? e.birth_date ?? '', e.id);
  insert('INSERT INTO audit_log(user_id,user_name,action,entity,entity_id,detail) VALUES(?,?,?,?,?,?)', null, `${e.name} (employee portal)`, 'update', 'employee_contact', e.id, 'address');
}

/* ------------------------------------------- férias ------------------------------------------- */
export function requestTimeOff(e, b) {
  if (!isDate(b?.start_date) || !isDate(b?.end_date)) throw bad('Invalid dates');
  if (b.end_date < b.start_date) throw bad('The last day is before the first day');
  const hours = Number(b.hours);
  if (!(hours > 0 && hours <= 400)) throw bad('Enter the hours (up to 400)');
  if (get("SELECT COUNT(*) AS n FROM pto_requests WHERE employee_id=? AND status='pending'", e.id).n >= 10) throw bad('You already have 10 requests waiting');
  return insert('INSERT INTO pto_requests(employee_id,start_date,end_date,hours,note) VALUES(?,?,?,?,?)', e.id, b.start_date, b.end_date, Math.round(hours * 100) / 100, String(b.note || '').slice(0, 300));
}
export function cancelTimeOff(e, reqId) {
  const r = run("UPDATE pto_requests SET status='cancelled' WHERE id=? AND employee_id=? AND status='pending'", reqId, e.id);
  if (!r.changes) throw new HttpError(404, 'Request not found');
}
export const listTimeOff = () => all(`SELECT p.*, e.name AS employee_name, e.pto_balance FROM pto_requests p JOIN employees e ON e.id=p.employee_id
  ORDER BY CASE p.status WHEN 'pending' THEN 0 ELSE 1 END, p.start_date DESC LIMIT 300`);
/** Aprovar desconta as horas do saldo (pode ficar negativo só se o dono marcar). */
export function decideTimeOff(reqId, decision, user, { allowNegative = false } = {}) {
  if (!['approved', 'denied'].includes(decision)) throw bad('Invalid decision');
  const r = get('SELECT p.*, e.pto_balance FROM pto_requests p JOIN employees e ON e.id=p.employee_id WHERE p.id=?', reqId);
  if (!r) throw new HttpError(404, 'Request not found');
  if (r.status !== 'pending') throw bad('This request was already decided');
  if (decision === 'approved' && r.hours > r.pto_balance + 1e-9 && !allowNegative) throw new HttpError(409, 'Not enough time off balance', { code: 'pto_balance', balance: r.pto_balance });
  if (decision === 'approved') run('UPDATE employees SET pto_balance=pto_balance-? WHERE id=?', r.hours, r.employee_id);
  run('UPDATE pto_requests SET status=?, decided_by=?, decided_at=CURRENT_TIMESTAMP WHERE id=?', decision, user?.name || '', reqId);
  return get('SELECT * FROM pto_requests WHERE id=?', reqId);
}
