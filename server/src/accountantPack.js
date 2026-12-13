// Pacote do contador: um ZIP com o que o contador pede para fazer a declaração anual (ou conferir o mês):
// balancete, balanço, resultado (competência e caixa), razão do período, plano de contas e os mesmos lançamentos
// prontos para importar no QuickBooks Online e no Xero. Tudo sai dos lançamentos de partidas dobradas; nada é estimado.
// Cabeçalhos em inglês porque o contador e os programas (QuickBooks, Xero) são dos EUA.
import { all, getSetting } from './db.js';
import { HttpError, isDate } from './accounting.js';
import * as rep from './reports.js';
import { zip } from './exportAll.js';

const amt = (c) => (Number(c || 0) / 100).toFixed(2);
const us = (iso) => `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}`;
const esc = (v) => {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+@\t\r]/.test(s) || /^-(?![\d.])/.test(s)) s = `'${s}`; // texto que começa com = + @ não vira fórmula no Excel
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
/** Linhas (arrays) em CSV padrão EUA, com BOM para o Excel. */
export const csv = (rows) => '﻿' + rows.map((r) => r.map(esc).join(',')).join('\r\n') + '\r\n';

// Tipo e "detail type" do QuickBooks Online para cada conta do Fluxo (a importação de contas pede os dois).
const QBO = {
  asset: { bank: ['Bank', 'Checking'], ar: ['Accounts receivable (A/R)', 'Accounts Receivable (A/R)'], inventory: ['Other Current Assets', 'Inventory'],
    fixed_asset: ['Fixed Assets', 'Machinery & Equipment'], accum_depr: ['Fixed Assets', 'Accumulated Depreciation'], '': ['Other Current Assets', 'Other Current Assets'] },
  liability: { ap: ['Accounts payable (A/P)', 'Accounts Payable (A/P)'], credit_card: ['Credit Card', 'Credit Card'], tax: ['Other Current Liabilities', 'Sales Tax Payable'],
    payroll_liab: ['Other Current Liabilities', 'Payroll Tax Payable'], loan: ['Long Term Liabilities', 'Notes Payable'], '': ['Other Current Liabilities', 'Other Current Liabilities'] },
  equity: { capital: ['Equity', "Owner's Equity"], retained: ['Equity', 'Retained Earnings'], draw: ['Equity', 'Partner Distributions'], opening: ['Equity', 'Opening Balance Equity'], '': ['Equity', "Owner's Equity"] },
  income: { sales: ['Income', 'Sales of Product Income'], services: ['Income', 'Service/Fee Income'], other_income: ['Other Income', 'Other Miscellaneous Income'], '': ['Income', 'Service/Fee Income'] },
  expense: { cogs: ['Cost of Goods Sold', 'Supplies & Materials - COGS'], payroll_wages: ['Expenses', 'Payroll Expenses'], payroll_exp: ['Expenses', 'Payroll Expenses'], depreciation: ['Other Expense', 'Depreciation'], '': ['Expenses', 'Other Miscellaneous Service Cost'] },
};
const qboType = (a) => { const t = QBO[a.type] || QBO.expense; return t[a.subtype] || t['']; };
const SOURCE = { doc: 'Invoice/Bill', payment: 'Payment', expense: 'Expense', bank: 'Bank', manual: 'Journal entry', payroll: 'Payroll', payroll_remit: 'Payroll tax payment',
  refund: 'Refund', opening: 'Opening balance', depreciation: 'Depreciation', asset_disposal: 'Asset disposal', adjust: 'Adjustment', trust_api: 'Trust account' };
const src = (s) => SOURCE[s] || s;

const accounts = () => all('SELECT id, code, name, type, subtype, active FROM accounts ORDER BY code');
const lines = (from, to) => all(`SELECT je.id AS entry_id, je.date, je.memo, je.source_type, a.code, a.name AS account, jl.debit, jl.credit,
    COALESCE(c.name,'') AS contact, COALESCE(cl.name,'') AS class
  FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id JOIN accounts a ON a.id=jl.account_id
  LEFT JOIN contacts c ON c.id=jl.contact_id LEFT JOIN classes cl ON cl.id=jl.class_id
  WHERE je.date>=? AND je.date<=? ORDER BY je.date, je.id, jl.id`, from, to);

function pnlRows(d) {
  const sec = (title, rows) => [[title, '', ''], ...rows.map((r) => [r.code, r.name, amt(r.balance)])];
  return [[`Profit and loss — ${d.basis === 'cash' ? 'cash basis' : 'accrual basis'}`, `${d.from} to ${d.to}`, ''], ['Code', 'Account', 'Amount'],
    ...sec('Income', d.income), ['', 'Total income', amt(d.totalIncome)], ...sec('Cost of goods sold', d.cogs), ['', 'Gross profit', amt(d.grossProfit)],
    ...sec('Expenses', d.opex), ['', 'Total expenses', amt(d.totalOpex)], ['', 'Net income', amt(d.netIncome)]];
}
function balanceRows(d) {
  const sec = (title, rows) => [[title, '', ''], ...rows.map((r) => [r.code, r.name, amt(r.balance)])];
  return [['Balance sheet', `as of ${d.asof}`, ''], ['Code', 'Account', 'Amount'], ...sec('Assets', d.assets), ['', 'Total assets', amt(d.totalAssets)],
    ...sec('Liabilities', d.liabilities), ['', 'Total liabilities', amt(d.totalLiabilities)], ...sec('Equity', d.equity), ['', 'Current-year earnings', amt(d.currentEarnings)],
    ['', 'Total equity', amt(d.totalEquity)], ['', 'Total liabilities and equity', amt(d.totalLiabilities + d.totalEquity)]];
}

/** Confere se os livros fecham antes de mandar ao contador. */
export function checks(from, to) {
  const tb = rep.trialBalance(to), bs = rep.balanceSheet(to);
  const pendingBank = all("SELECT COUNT(*) AS n FROM bank_txns WHERE status='pending' AND date>=? AND date<=?", from, to)[0].n;
  const drafts = all("SELECT COUNT(*) AS n FROM docs WHERE status='draft' AND type IN ('invoice','bill') AND issue_date>=? AND issue_date<=?", from, to)[0].n;
  return { from, to, debitsEqualCredits: tb.totalDebit === tb.totalCredit, balanceSheetBalances: !!bs.balanced, pendingBank, drafts, lockDate: getSetting('lock_date', '') };
}

const README = (company, from, to, c) => `Accountant package — ${company}
Period: ${from} to ${to} (balance sheet and trial balance as of ${to}). Amounts in US dollars.

Checks: debits = credits: ${c.debitsEqualCredits ? 'YES' : 'NO'} · balance sheet balances: ${c.balanceSheetBalances ? 'YES' : 'NO'} · bank transactions still to review: ${c.pendingBank} · draft invoices/bills: ${c.drafts}${c.lockDate ? ` · books closed through ${c.lockDate}` : ''}

Files
- trial_balance.csv ............ trial balance as of ${to}
- balance_sheet.csv ............ balance sheet as of ${to}
- profit_and_loss_accrual.csv .. income statement, accrual basis (by invoice/bill date)
- profit_and_loss_cash.csv ..... income statement, cash basis (by payment date)
- general_ledger.csv ........... every journal line in the period (debit/credit)
- chart_of_accounts.csv ........ all accounts
- quickbooks_accounts.csv ...... chart of accounts for QuickBooks Online (Settings > Import data > Chart of accounts) — import this first
- quickbooks_journal.csv ....... the same journal lines for QuickBooks Online (Settings > Import data > Journal entries)
- xero_manual_journal.csv ...... the same journal lines for Xero (Accounting > Manual journals > Import); debit positive, credit negative

Generated by Fluxo. Check the import template of each program: they change their formats from time to time.
`;

/** Monta o ZIP do período. */
export function buildPack(from, to, now = new Date()) {
  if (!isDate(from) || !isDate(to) || from > to) throw new HttpError(400, 'Invalid period');
  const company = getSetting('company_name', 'Company') || 'Company';
  const c = checks(from, to);
  const tb = rep.trialBalance(to);
  const ls = lines(from, to);
  const files = [
    { name: 'README.txt', data: README(company, from, to, c) },
    { name: 'trial_balance.csv', data: csv([['Code', 'Account', 'Type', 'Debit', 'Credit'], ...tb.rows.map((r) => [r.code, r.name, r.type, r.debitBalance ? amt(r.debitBalance) : '', r.creditBalance ? amt(r.creditBalance) : '']), ['', 'Total', '', amt(tb.totalDebit), amt(tb.totalCredit)]]) },
    { name: 'balance_sheet.csv', data: csv(balanceRows(rep.balanceSheet(to))) },
    { name: 'profit_and_loss_accrual.csv', data: csv(pnlRows(rep.profitAndLoss(from, to, 'accrual'))) },
    { name: 'profit_and_loss_cash.csv', data: csv(pnlRows(rep.profitAndLoss(from, to, 'cash'))) },
    { name: 'general_ledger.csv', data: csv([['Date', 'Entry', 'Source', 'Memo', 'Account code', 'Account', 'Name', 'Class', 'Debit', 'Credit'],
      ...ls.map((l) => [l.date, l.entry_id, src(l.source_type), l.memo, l.code, l.account, l.contact, l.class, l.debit ? amt(l.debit) : '', l.credit ? amt(l.credit) : ''])]) },
    { name: 'chart_of_accounts.csv', data: csv([['Code', 'Account', 'Type', 'Subtype', 'Active'], ...accounts().map((a) => [a.code, a.name, a.type, a.subtype, a.active ? 'Yes' : 'No'])]) },
    { name: 'quickbooks_accounts.csv', data: csv([['Account Number', 'Account Name', 'Type', 'Detail Type'], ...accounts().filter((a) => a.active).map((a) => { const [t, dt] = qboType(a); return [a.code, a.name, t, dt]; })]) },
    { name: 'quickbooks_journal.csv', data: csv([['Journal No.', 'Journal Date', 'Account Name', 'Debits', 'Credits', 'Description', 'Name', 'Memo'],
      ...ls.map((l) => [`FLX-${l.entry_id}`, us(l.date), l.account, l.debit ? amt(l.debit) : '', l.credit ? amt(l.credit) : '', l.memo, l.contact, src(l.source_type)])]) },
    { name: 'xero_manual_journal.csv', data: csv([['*Narration', '*Date', 'Description', '*AccountCode', '*TaxRate', '*Amount', 'TrackingName1', 'TrackingOption1'],
      ...ls.map((l) => [`FLX-${l.entry_id} ${l.memo || ''}`.trim(), us(l.date), l.contact, l.code, 'Tax Exempt', amt(l.debit - l.credit), l.class ? 'Class' : '', l.class])]) },
  ];
  const slug = String(company).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'company';
  return { filename: `${slug}-accountant-${from}_${to}.zip`, buffer: zip(files, now), checks: c };
}
