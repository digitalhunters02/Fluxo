// "Pergunte ao Fluxo": o botão de IA que fica em toda tela. Junta os números já calculados de cada empresa que a pessoa
// pode ver (a atual, ou todas as empresas ligadas ao login dela pelo "trocar de empresa") e a IA responde só com eles.
// Só lê: nada é lançado, enviado ou pago daqui. Sem IA (plano, chave ou franquia), devolve a lista de pendências pronta.
import { all, get } from './db.js';
import { HttpError, today, addDays } from './accounting.js';
import * as rep from './reports.js';
import * as assistant from './assistant.js';
import * as tenants from './tenants.js';
import { effectivePerms } from './auth.js';
import { hasFeature } from './plans.js';
import * as ai from './aiAssist.js';

const usd = (c) => `${c < 0 ? '-' : ''}$${(Math.abs(c || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const MAX_COMPANIES = 12;
/** Títulos em inglês só para a IA entender (a tela traduz pela chave). */
const TASK = {
  recurring: 'Create this month’s recurring invoices', drafts: 'Issue the draft invoices', overdue: 'Follow up on overdue invoices', ar_review: 'Review who owes you',
  approvals: 'Approve the bills waiting for approval', bills_due: 'Pay the bills due in the next 7 days', receipts: 'Attach receipts to this month’s expenses',
  bank_ai: 'Let the AI suggest categories for bank transactions', bank_accept: 'Record the suggested bank transactions', bank_rest: 'Categorize the remaining bank transactions',
  reconcile: 'Reconcile the bank and card statements', pay_runs: 'Run payroll for the period', payroll_taxes: 'Pay payroll taxes', sales_tax: 'File and pay sales tax',
  estimated_tax: 'Pay quarterly estimated taxes', depreciation: 'Post depreciation', summary: 'Month summary', close_month: 'Close the month', accountant_pack: 'Download the accountant package',
  tax_forms: 'Send W-2 and 1099 forms', send_accountant: 'Send the package to your accountant',
  new_hire: 'Report new hires to Utah (within 20 days)', time_off: 'Answer time off requests', ut_withholding: 'File and pay Utah withholding', ut_ui: 'File the Utah unemployment report (DWS)',
};
const MONEY_KEYS = ['payroll_taxes', 'sales_tax', 'ut_withholding', 'ut_ui'];

const daysLate = (due) => Math.max(0, Math.round((Date.parse(today()) - Date.parse(due)) / 86400000));
const canRead = (u, m) => effectivePerms(u).read.includes(m);

/** Pendências e números de UMA empresa (roda dentro dela). `u` = o login da pessoa nessa empresa. */
export function companyFacts(u) {
  const t = today(), period = t.slice(0, 7);
  const slug = tenants.currentSlug();
  const name = slug ? tenants.tenantName(slug) : (get("SELECT value FROM settings WHERE key='company_name'")?.value || 'My company');
  const reports = canRead(u, 'reports');
  const out = { slug, company: name, links: [] };
  const link = (path, label, vars = []) => { const id = `${slug || 'here'}:${path}`; if (!out.links.some((l) => l.id === id)) out.links.push({ id, slug, path, label, vars, company: name }); return id; };
  link('/assistant', 'Checklist');

  // lista do mês (só itens que esta pessoa vê; os bloqueados pelo plano ficam de fora)
  const c = assistant.checklist(period);
  const open = c.items.filter((i) => i.status === 'todo' && canRead(u, assistant.AREA_MODULE[i.area] || 'accounting'));
  out.pending = open.map((i) => ({ key: i.key, area: i.area, detail: i.detail, extra: i.extra }));
  out.checklist = { done: c.done, total: c.total };
  const facts = {
    company: name,
    checklist_this_month: `${c.done} of ${c.total} done`,
    open_tasks: open.map((i) => {
      const d = i.detail;
      const detail = d === null || d === undefined ? '' : MONEY_KEYS.includes(i.key) ? `owed ${usd(d)}` : i.key === 'estimated_tax' ? `profit this year ${usd(d)}, set aside about ${usd(i.extra?.setAside || 0)}` : `${d} to do`;
      return { task: TASK[i.key] || i.key, area: i.area, detail };
    }),
  };

  if (canRead(u, 'sales')) {
    const od = all(`SELECT d.id, d.number, d.due_date, d.total-d.paid AS bal, c.name AS who FROM docs d JOIN contacts c ON c.id=d.contact_id
      WHERE d.type='invoice' AND d.status IN ('sent','partial') AND d.total-d.paid>0 AND d.due_date<? ORDER BY d.due_date LIMIT 5`, t);
    const sum = get(`SELECT COALESCE(SUM(total-paid),0) AS v, COUNT(*) AS n FROM docs WHERE type='invoice' AND status IN ('sent','partial') AND total-paid>0 AND due_date<?`, t);
    out.overdue = { v: sum.v, n: sum.n };
    facts.overdue_invoices = { count: sum.n, total: usd(sum.v), oldest: od.map((d) => ({ number: d.number, customer: d.who, balance: usd(d.bal), due: d.due_date, days_late: daysLate(d.due_date), link: link(`/document/${d.id}`, 'Invoice {0}', [d.number]) })) };
    if (sum.n) link('/invoices', 'Invoices');
  }
  if (canRead(u, 'purchases')) {
    const soon = addDays(t, 7);
    const bills = all(`SELECT d.id, d.number, d.due_date, d.total-d.paid AS bal, c.name AS who FROM docs d JOIN contacts c ON c.id=d.contact_id
      WHERE d.type='bill' AND d.status IN ('open','partial') AND d.total-d.paid>0 AND d.due_date<=? ORDER BY d.due_date LIMIT 5`, soon);
    const sum = get(`SELECT COALESCE(SUM(total-paid),0) AS v, COUNT(*) AS n FROM docs WHERE type='bill' AND status IN ('open','partial') AND total-paid>0 AND due_date<=?`, soon);
    out.billsSoon = { v: sum.v, n: sum.n };
    facts.bills_due_in_7_days_or_late = { count: sum.n, total: usd(sum.v), list: bills.map((d) => ({ number: d.number, vendor: d.who, balance: usd(d.bal), due: d.due_date, late: d.due_date < t })) };
    if (sum.n) link('/bills', 'Bills');
    const grp = get(`SELECT COUNT(*) AS n, COALESCE(SUM(total-paid),0) AS v FROM docs WHERE group_ref IS NOT NULL AND type IN ('invoice','bill') AND status IN ('sent','open','partial') AND total-paid>0`);
    if (grp.n) facts.open_between_group_companies = { count: grp.n, total: usd(grp.v) };
  }
  if (canRead(u, 'banking')) {
    const items = all(`SELECT institution_name, status, error_code, last_sync FROM plaid_items WHERE demo=0`);
    const stale = addDays(t, -3);
    const problems = items.filter((i) => i.status !== 'ok' || !i.last_sync || String(i.last_sync).slice(0, 10) < stale);
    const pendingBank = get(`SELECT COUNT(*) AS n FROM bank_txns WHERE status='pending'`).n;
    facts.banking = { connected_banks: items.length, connections_needing_attention: problems.map((i) => ({ bank: i.institution_name || 'Bank', status: i.status, last_update: i.last_sync ? String(i.last_sync).slice(0, 10) : 'never' })), bank_transactions_to_review: pendingBank };
    out.bankProblems = problems.length; out.bankPending = pendingBank;
    if (pendingBank) link('/banking', 'Banking');
    if (problems.length) link('/connections', 'Bank connections');
  }
  if (reports) {
    const d = rep.dashboard();
    const ytd = rep.profitAndLoss(`${t.slice(0, 4)}-01-01`, t);
    facts.numbers = {
      cash_in_the_books: usd(d.cash), ...(d.bank ? { cash_the_bank_reports: usd(d.bank.cash), credit_card_debt: usd(d.bank.cardDebt), loan_debt: usd(d.bank.loanDebt) } : {}),
      customers_owe_you: usd(d.receivable.v), you_owe_vendors: usd(d.payable.v), cash_forecast_30_days: usd(d.forecast30),
      this_month: { income: usd(d.month.income), expenses: usd(d.month.expense), profit: usd(d.month.profit) },
      year_to_date: { income: usd(ytd.totalIncome), expenses: usd(ytd.totalCogs + ytd.totalOpex), profit: usd(ytd.netIncome) },
    };
    link('/reports', 'Reports');
  }
  for (const i of open) {
    if (i.area === 'payroll') link('/payroll', 'Payroll');
    if (i.area === 'close') link('/close', 'Month close');
  }
  out.facts = facts;
  return out;
}

/** Empresas que entram na resposta: a atual, ou todas as ligadas ao login (só onde o login está ativo). */
function gather(user, scope) {
  const here = tenants.currentSlug();
  const list = [companyFacts(user)];
  if (scope !== 'all' || !tenants.multiEnabled() || !here) return list;
  for (const c of tenants.personCompanies(here, user.id).filter((x) => x.slug !== here && x.status !== 'suspended').slice(0, MAX_COMPANIES - 1)) {
    try {
      const f = tenants.inTenant(c.slug, () => {
        const u = get('SELECT * FROM users WHERE id=? AND active=1', c.user_id);
        return u ? companyFacts(u) : null;
      });
      if (f) list.push(f);
    } catch (e) { console.error('[ask] company', c.slug, String(e?.message || e).slice(0, 200)); }
  }
  return list;
}

/** Pergunta. Responde com a IA quando dá; senão (ou se a IA errar um valor) devolve só as pendências prontas. */
export async function ask(question, { scope = 'here', lang } = {}, user) {
  const q = String(question || '').trim();
  if (!q) throw new HttpError(400, 'Type your question');
  const companies = gather(user, scope === 'all' ? 'all' : 'here');
  const pending = companies.map(({ facts, links, ...c }) => c);
  const links = companies.flatMap((c) => c.links);
  const facts = { today: today(), companies: companies.map((c) => c.facts) };
  const base = { pending, links: [], companies: companies.length };
  if (!hasFeature('ai_assistant')) return { ...base, text: '', source: 'none', reason: 'plan' };
  const st = ai.aiStatus();
  if (!st.configured) return { ...base, text: '', source: 'none', reason: 'not_configured' };
  if (st.used >= st.limit) return { ...base, text: '', source: 'none', reason: 'limit' };
  const r = await ai.answerQuestion(q, facts, { lang, links: links.map(({ id, company, label, vars }) => ({ id, company, label: label.replace('{0}', vars[0] ?? '') })) });
  return { ...base, text: r.text, source: r.source, links: links.filter((l) => r.links.includes(l.id)).map(({ id, ...l }) => l), left: Math.max(0, st.left - 1) };
}
