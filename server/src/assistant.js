// Assistente com lista de tarefas por área (Vendas, Compras, Banco, Folha, Impostos, Fechamento do mês, Fim do ano).
// Cada item:
//  - se marca sozinho quando o sistema vê que está feito (status 'done');
//  - tem uma ação: 'run' (o Fluxo faz na hora e mostra o resultado), 'confirm' (mostra antes o que vai acontecer e só faz
//    com o "confirmar" da pessoa), 'link' (abre a tela certa: coisas que mexem com dinheiro de verdade ou pedem olho humano)
//    ou 'tick' (a pessoa marca quando fez fora do sistema).
// Nada aqui manda e-mail, paga conta ou envia formulário ao governo: a IA prepara, a pessoa aprova e envia.
import { all, get, run, insert, getSetting } from './db.js';
import * as acc from './accounting.js';
import * as bank from './banking.js';
import * as ai from './aiAssist.js';
import * as assets from './assets.js';
import * as close from './close.js';
import * as rep from './reports.js';
import * as gbill from './groupBilling.js';
import { needsApproval } from './guard.js';
import * as utah from './payrollUtah.js';
import { hasFeature, hasAddon } from './plans.js';

const { HttpError, today, addDays } = acc;
const bad = (m) => new HttpError(400, m);
export const AREAS = ['sales', 'purchases', 'banking', 'payroll', 'taxes', 'close', 'year'];
/** Módulo de permissão de cada área (quem pode escrever ali pode rodar as ações). */
export const AREA_MODULE = { sales: 'sales', purchases: 'purchases', banking: 'banking', payroll: 'payroll', taxes: 'accounting', close: 'accounting', year: 'accounting' };

const monthStart = (p) => `${p}-01`;
const monthEnd = (p) => close.lastDayOf(p);
const n = (sql, ...a) => get(sql, ...a)?.n ?? 0;
const balanceOf = (subtype, asof) => get(`SELECT COALESCE(SUM(jl.credit-jl.debit),0) AS v FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id
  JOIN accounts a ON a.id=jl.account_id WHERE a.subtype=? AND je.date<=?`, subtype, asof).v;
const lastRun = (period, key) => {
  const r = get('SELECT at, by_name, message, vars, data FROM assistant_runs WHERE period=? AND key=? ORDER BY id DESC LIMIT 1', period, key);
  if (!r) return null;
  const j = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
  return { at: r.at, by: r.by_name, message: r.message, vars: j(r.vars) || [], data: j(r.data) };
};
const ticked = (period, key) => get('SELECT done_by, done_at FROM assistant_ticks WHERE period=? AND key=?', period, key) || null;
const overdueIds = () => all("SELECT id FROM docs WHERE type='invoice' AND status IN ('sent','partial') AND total-paid>0 AND due_date<? ORDER BY due_date", today()).map((r) => r.id);
const draftInvoices = (end) => all("SELECT id, number, total FROM docs WHERE type='invoice' AND status='draft' AND issue_date<=? ORDER BY issue_date, id", end);

/* ---------------------------------- itens ---------------------------------- */
// Cada item: area, key, feature (plano), when(period) (só aparece se true), check(period) -> { done, detail?, na? }, action, go(period, user) -> resultado
/** Prazos de Utah em aberto que vencem até o fim do mês da lista (ou já venceram). */
const utahDue = (p) => { const end = monthEnd(p); return utah.dueItems(end < today() ? end : today()).filter((x) => x.due <= end); };
const ITEMS = [
  // --------------------------------- Vendas ---------------------------------
  { area: 'sales', key: 'recurring', feature: 'recurring', action: { kind: 'run' },
    check: () => { const d = n("SELECT COUNT(*) AS n FROM recurring WHERE active=1 AND next_date<=?", today()); return { done: d === 0, detail: d }; },
    go: (_p, user) => {
      const made = acc.runRecurring(today(), user);
      for (const d of made) gbill.syncInvoice(d.id);
      const failed = n("SELECT COUNT(*) AS n FROM recurring WHERE active=1 AND last_error!=''");
      return { message: failed ? '{0} recurring invoices created; {1} could not be created (see Recurring)' : '{0} recurring invoices created', vars: [made.length, failed], link: '/recurring' };
    } },
  { area: 'sales', key: 'drafts', action: { kind: 'confirm' },
    check: (p) => { const d = draftInvoices(monthEnd(p)).length; return { done: d === 0, detail: d }; },
    preview: (p) => { const rows = draftInvoices(monthEnd(p)); return { message: '{0} draft invoices will be issued (they become receivables; nothing is emailed)', vars: [rows.length], data: { docs: rows.slice(0, 30) } }; },
    go: (p, user) => {
      let ok = 0; const errors = [];
      for (const d of draftInvoices(monthEnd(p))) {
        try { acc.setDocStatus(d.id, 'post', user); gbill.syncInvoice(d.id); ok++; } catch (e) { errors.push({ number: d.number, error: e.message }); }
      }
      return { message: errors.length ? '{0} invoices issued; {1} need your attention' : '{0} invoices issued', vars: [ok, errors.length], data: { errors }, link: '/invoices' };
    } },
  { area: 'sales', key: 'overdue', action: { kind: 'run' },
    check: () => { const d = overdueIds().length; return { done: d === 0, detail: d }; },
    go: async () => {
      const ids = overdueIds().slice(0, 10), drafts = [];
      let usedAi = true;
      for (const id of ids) {
        const doc = get("SELECT d.id, d.number, d.total-d.paid AS balance, c.name AS contact, c.email FROM docs d JOIN contacts c ON c.id=d.contact_id WHERE d.id=?", id);
        try {
          if (!usedAi) throw new Error('skip');
          const r = await ai.draftCollection(id, {});
          drafts.push({ ...doc, subject: r.subject, body: r.body, source: r.source });
        } catch {
          usedAi = false; // sem IA (não ligada, fora do plano ou sem franquia): lista para cobrar pela tela da fatura
          drafts.push({ ...doc, subject: '', body: '', source: 'none' });
        }
      }
      const withText = drafts.filter((d) => d.body).length;
      return { message: withText ? 'Collection messages written for {0} overdue invoices. Open each one to review and send.' : '{1} overdue invoices listed. Open each one to send a reminder.', vars: [withText, drafts.length], data: { drafts } };
    } },
  { area: 'sales', key: 'ar_review', action: { kind: 'tick', link: '/reports/ar-aging' }, check: () => ({ done: false }) },

  // --------------------------------- Compras --------------------------------
  { area: 'purchases', key: 'approvals', feature: 'approvals', action: { kind: 'link', link: '/bills' },
    check: (p) => { const d = all("SELECT id FROM docs WHERE type='bill' AND status IN ('open','partial') AND issue_date<=?", monthEnd(p)).map((r) => acc.loadDoc(r.id)).filter(needsApproval).length; return { done: d === 0, detail: d }; } },
  { area: 'purchases', key: 'bills_due', action: { kind: 'link', link: '/bills' },
    check: () => { const d = n("SELECT COUNT(*) AS n FROM docs WHERE type='bill' AND status IN ('open','partial') AND total-paid>0 AND due_date<=?", addDays(today(), 7)); return { done: d === 0, detail: d }; } },
  { area: 'purchases', key: 'receipts', action: { kind: 'link', link: '/expenses' },
    check: (p) => { const d = n("SELECT COUNT(*) AS n FROM expenses WHERE date>=? AND date<=? AND (receipt IS NULL OR receipt='')", monthStart(p), monthEnd(p)); return { done: d === 0, detail: d }; } },

  // ---------------------------------- Banco ---------------------------------
  { area: 'banking', key: 'bank_ai', feature: 'ai_assistant', action: { kind: 'run' },
    check: (p) => { const d = n("SELECT COUNT(*) AS n FROM bank_txns WHERE status='pending' AND suggested_account_id IS NULL AND suggested_line_id IS NULL AND date<=?", monthEnd(p)); return { done: d === 0, detail: d }; },
    go: async () => {
      bank.refreshMatches(null); // o que já existe no livro é casado primeiro, sem gastar IA
      const r = await ai.categorizePending();
      return { message: '{0} transactions got a suggested category; {1} were left for you', vars: [r.suggested, r.skipped], link: '/banking' };
    } },
  { area: 'banking', key: 'bank_accept', action: { kind: 'confirm' },
    check: (p) => { const d = n("SELECT COUNT(*) AS n FROM bank_txns WHERE status='pending' AND (suggested_account_id IS NOT NULL OR suggested_line_id IS NOT NULL) AND date<=?", monthEnd(p)); return { done: d === 0, detail: d }; },
    preview: (p) => {
      const rows = all(`SELECT b.date, b.description, b.amount, a.name AS account, b.suggestion_source AS source FROM bank_txns b LEFT JOIN accounts a ON a.id=b.suggested_account_id
        WHERE b.status='pending' AND (b.suggested_account_id IS NOT NULL OR b.suggested_line_id IS NOT NULL) AND b.date<=? ORDER BY b.date DESC LIMIT 30`, monthEnd(p));
      return { message: '{0} bank transactions will be recorded with the suggested category or matched to what is already in the books', vars: [rows.length], data: { txns: rows } };
    },
    go: (_p, user) => {
      const a = bank.acceptAllSuggestions(null, user, { ai: false }), b = bank.acceptAllSuggestions(null, user, { ai: true });
      return { message: '{0} transactions recorded and {1} matched', vars: [a.categorized + b.categorized, a.matched + b.matched], link: '/banking' };
    } },
  { area: 'banking', key: 'bank_rest', action: { kind: 'link', link: '/banking' },
    check: (p) => { const d = n("SELECT COUNT(*) AS n FROM bank_txns WHERE status='pending' AND date<=?", monthEnd(p)); return { done: d === 0, detail: d }; } },
  { area: 'banking', key: 'reconcile', action: { kind: 'link', link: '/banking' },
    check: (p) => { const it = close.checklist(p).items.find((i) => i.key === 'bank_rec'); return { done: !!it?.done }; } },

  // ---------------------------------- Folha ---------------------------------
  { area: 'payroll', key: 'pay_runs', addon: 'payroll', action: { kind: 'link', link: '/payroll' },
    check: (p) => {
      if (!n('SELECT COUNT(*) AS n FROM employees WHERE active=1')) return { done: true, na: true };
      const d = n("SELECT COUNT(*) AS n FROM pay_runs WHERE status='draft' AND pay_date<=?", monthEnd(p));
      return { done: d === 0, detail: d };
    } },
  { area: 'payroll', key: 'payroll_taxes', addon: 'payroll', action: { kind: 'tick', link: '/payroll' },
    check: (p) => {
      if (!n('SELECT COUNT(*) AS n FROM employees WHERE active=1')) return { done: true, na: true };
      const owed = balanceOf('payroll_liab', monthEnd(p));
      return { done: owed <= 0, detail: owed };
    } },
  // Utah (só aparece para quem tem funcionário trabalhando em Utah): aviso de contratação, imposto estadual e seguro-desemprego.
  { area: 'payroll', key: 'new_hire', addon: 'payroll', action: { kind: 'link', link: '/payroll/utah' },
    check: () => { const h = utah.newHires(); if (!h.rows.length) return { done: true, na: true }; return { done: h.pending === 0, detail: h.pending }; } },
  { area: 'payroll', key: 'time_off', addon: 'payroll', action: { kind: 'link', link: '/payroll/time-off' },
    check: () => { const d = n("SELECT COUNT(*) AS n FROM pto_requests WHERE status='pending'"); if (!d && !n('SELECT COUNT(*) AS n FROM pto_requests')) return { done: true, na: true }; return { done: d === 0, detail: d }; } },
  { area: 'taxes', key: 'ut_withholding', addon: 'payroll', action: { kind: 'link', link: '/payroll/utah' },
    check: (p) => { const due = utahDue(p).filter((x) => x.area === 'wh'); if (!due.length && !utah.isUtahEmployer()) return { done: true, na: true }; return { done: due.length === 0, detail: due.reduce((s, x) => s + x.amount, 0) }; } },
  { area: 'taxes', key: 'ut_ui', addon: 'payroll', action: { kind: 'link', link: '/payroll/utah' },
    check: (p) => { const due = utahDue(p).filter((x) => x.area === 'ui'); if (!due.length && !utah.isUtahEmployer()) return { done: true, na: true }; return { done: due.length === 0, detail: due.reduce((s, x) => s + x.amount, 0) }; } },

  // --------------------------------- Impostos -------------------------------
  { area: 'taxes', key: 'sales_tax', action: { kind: 'tick', link: '/reports/tax' },
    check: (p) => { const owed = balanceOf('tax', monthEnd(p)); return { done: owed <= 0, detail: owed }; } },
  { area: 'taxes', key: 'estimated_tax', action: { kind: 'tick' },
    when: (p) => ['01', '04', '06', '09'].includes(p.slice(5, 7)),
    check: (p) => { const y = p.slice(0, 4), pl = rep.profitAndLoss(`${y}-01-01`, monthEnd(p)); return { done: false, detail: pl.netIncome, extra: { setAside: Math.max(0, Math.round(pl.netIncome * 0.3)) } }; } },

  // ---------------------------- Fechamento do mês ---------------------------
  { area: 'close', key: 'depreciation', feature: 'fixed_assets', action: { kind: 'run' },
    check: (p) => { const it = close.checklist(p).items.find((i) => i.key === 'depreciation'); return { done: !!it?.done }; },
    go: (p, user) => { const r = assets.depreciate(p, user); const posted = Array.isArray(r?.posted) ? r.posted.length : Number(r?.posted || 0); return { message: '{0} depreciation entries posted', vars: [posted], link: '/assets' }; } },
  { area: 'close', key: 'summary', feature: 'ai_assistant', action: { kind: 'run' },
    check: (p) => ({ done: !!lastRun(p, 'summary') }),
    go: async (p) => { const r = await ai.explainPeriod(monthStart(p), monthEnd(p), {}); return { message: '{0}', vars: [r.text || r.summary || ''], data: { text: r.text || r.summary || '' } }; } },
  { area: 'close', key: 'close_month', feature: 'close_checklist', action: { kind: 'confirm' },
    check: (p) => { const c = close.checklist(p); return { done: c.locked, detail: c.items.filter((i) => !i.done).length }; },
    preview: (p) => { const c = close.checklist(p); return { message: c.ready ? 'The books will be locked through {0}. Nobody can change entries up to that date.' : 'Not ready: {1} items of the month close are still open', vars: [c.end, c.items.filter((i) => !i.done).length], data: { items: c.items, ready: c.ready } }; },
    go: (p) => { const c = close.closeMonth(p); return { message: 'Books closed through {0}', vars: [c.end], link: '/close' }; } },

  // -------------------------------- Fim do ano -------------------------------
  { area: 'year', key: 'accountant_pack', feature: 'reports_full', action: { kind: 'download' },
    check: (p) => ({ done: !!lastRun(p.slice(0, 4), 'accountant_pack') }) },
  { area: 'year', key: 'tax_forms', action: { kind: 'tick', link: '/payroll' }, when: (p) => ['12', '01'].includes(p.slice(5, 7)), check: () => ({ done: false }) },
  { area: 'year', key: 'send_accountant', action: { kind: 'tick' }, when: (p) => ['12', '01', '02', '03'].includes(p.slice(5, 7)), check: () => ({ done: false }) },
];

const yearKey = (it, p) => (it.area === 'year' ? p.slice(0, 4) : p); // itens do ano ficam marcados no ano, não no mês
const allowed = (it) => (it.feature ? hasFeature(it.feature) : true) && (it.addon ? hasAddon(it.addon) : true);
const findItem = (key) => { const it = ITEMS.find((i) => i.key === key); if (!it) throw new HttpError(404, 'Task not found'); return it; };
export const checkPeriod = (p) => { if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(p || ''))) throw bad('Invalid month'); return p; };

/** A lista do mês (de uma área ou de todas). */
export function checklist(period, area = null) {
  checkPeriod(period);
  if (area && !AREAS.includes(area)) throw bad('Invalid area');
  const items = [];
  for (const it of ITEMS) {
    if (area && it.area !== area) continue;
    if (it.when && !it.when(period)) continue;
    const pk = yearKey(it, period);
    const base = { key: it.key, area: it.area, action: it.action, feature: it.feature || null, addon: it.addon || null, last: lastRun(pk, it.key) };
    if (!allowed(it)) { items.push({ ...base, status: 'locked' }); continue; }
    let c;
    try { c = it.check(period); } catch (e) { c = { done: false, error: e.message }; }
    const tk = it.action.kind === 'tick' ? ticked(pk, it.key) : null;
    const done = c.na || c.done || !!tk;
    items.push({ ...base, status: c.na ? 'na' : done ? 'done' : 'todo', detail: c.detail ?? null, extra: c.extra || null, error: c.error || null, tick: tk });
  }
  const counted = items.filter((i) => ['done', 'todo'].includes(i.status));
  return { period, area, items, done: counted.filter((i) => i.status === 'done').length, total: counted.length };
}

function log(period, key, user, r) {
  insert('INSERT INTO assistant_runs(period,key,by_name,message,vars,data) VALUES(?,?,?,?,?,?)', period, key, user?.name || '', r.message || '', JSON.stringify(r.vars || []), JSON.stringify(r.data ?? null));
}

/** Marca (ou desmarca) um item que a pessoa faz fora do sistema. */
export function tick(period, key, done, user) {
  checkPeriod(period);
  const it = findItem(key);
  if (it.action.kind !== 'tick') throw bad('This task is checked by the system');
  if (!allowed(it)) throw new HttpError(402, 'Your plan does not include this feature', { feature: it.feature });
  const pk = yearKey(it, period);
  if (done) run('INSERT INTO assistant_ticks(period,key,done_by,done_at) VALUES(?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(period,key) DO UPDATE SET done_by=excluded.done_by, done_at=excluded.done_at', pk, key, user?.name || '');
  else run('DELETE FROM assistant_ticks WHERE period=? AND key=?', pk, key);
  return checklist(period, it.area);
}

/** Faz a tarefa. As de 'confirm' sem confirm=true só devolvem a prévia (nada muda). */
export async function runTask(period, key, { confirm = false } = {}, user) {
  checkPeriod(period);
  const it = findItem(key);
  if (!allowed(it)) throw new HttpError(402, 'Your plan does not include this feature', { feature: it.feature || it.addon });
  if (!['run', 'confirm', 'download'].includes(it.action.kind)) throw bad('Open the screen to do this task');
  if (it.action.kind === 'download') { log(yearKey(it, period), key, user, { message: 'Accountant package downloaded', vars: [] }); return { ok: true, checklist: checklist(period, it.area) }; }
  if (it.action.kind === 'confirm' && !confirm) return { preview: it.preview(period), needsConfirm: true };
  const r = await it.go(period, user);
  log(yearKey(it, period), key, user, r);
  return { result: r, checklist: checklist(period, it.area) };
}
