// Contador e grupo de empresas: resultado em regime de caixa, pacote do contador (ZIP) e cobrança entre empresas do mesmo grupo
// (a fatura de A para B vira conta a pagar em B, com contas "Intercompany" que o consolidado tira da soma).
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { createStripeMock } from './mocks/stripe.js';

const { server: mock } = createStripeMock();
await new Promise((r) => mock.listen(0, r));
process.env.FLUXO_DB = ':memory:'; process.env.FLUXO_MULTI = '1';
process.env.STRIPE_SECRET_KEY = 'sk_test_123'; process.env.STRIPE_API_BASE = `http://127.0.0.1:${mock.address().port}`;
process.env.APP_URL = 'https://app.fluxo.test'; process.env.FLUXO_ALLOW_MANUAL_PLAN = '1';

const acc = await import('../src/accounting.js');
const { app } = await import('../src/index.js');
const server = app.listen(0);
const root = `http://127.0.0.1:${server.address().port}`;
const call = async (p, method = 'GET', body, tk = '') => {
  const r = await fetch(`${root}/api${p}`, { method, headers: { 'content-type': 'application/json', ...(tk ? { authorization: `Bearer ${tk}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const buf = Buffer.from(await r.arrayBuffer());
  let json = {}; try { json = JSON.parse(buf.toString('utf8')); } catch { /* binário */ }
  return { status: r.status, body: json, buf, headers: r.headers };
};
const T = {};
const t = acc.today();
const y = t.slice(0, 4);
async function company(key) {
  const r = await call('/setup', 'POST', { company_name: `Co ${key.toUpperCase()}`, name: key, email: `${key}@grupo.test`, password: 'senha1234', lang: 'en' });
  assert.equal(r.status, 200, JSON.stringify(r.body)); T[key] = r.body.token;
  assert.equal((await call('/plan', 'PUT', { plan: 'business', payroll: false }, T[key])).status, 200);
}
const accounts = async (tk) => (await call('/accounts/lookup', 'GET', undefined, tk)).body;
const bankId = async (tk) => (await accounts(tk)).find((a) => a.code === '1010').id;
/** Lê os nomes dos arquivos de um ZIP (cabeçalhos locais). */
function zipEntries(buf) {
  const out = {};
  for (let i = 0; i + 30 < buf.length;) {
    if (buf.readUInt32LE(i) !== 0x04034b50) break;
    const size = buf.readUInt32LE(i + 18), nlen = buf.readUInt16LE(i + 26), xlen = buf.readUInt16LE(i + 28);
    const name = buf.subarray(i + 30, i + 30 + nlen).toString('utf8');
    const data = buf.subarray(i + 30 + nlen + xlen, i + 30 + nlen + xlen + size);
    out[name] = zlib.inflateRawSync(data).toString('utf8');
    i += 30 + nlen + xlen + size;
  }
  return out;
}

test('empresas de teste', async () => { await company('a'); await company('b'); });

test('resultado em regime de caixa: receita só do que foi recebido, despesa só do que foi pago', async () => {
  const c = await call('/contacts', 'POST', { kind: 'both', name: 'Cliente Caixa' }, T.a);
  const inv = await call('/docs/invoice', 'POST', { contact_id: c.body.id, issue_date: t, due_date: t, post: true, lines: [{ description: 'serviço', qty: 1, unit_price: 100000 }] }, T.a);
  assert.equal(inv.status, 200, JSON.stringify(inv.body));
  assert.equal((await call(`/doc/${inv.body.id}/payments`, 'POST', { date: t, amount: 40000, account_id: await bankId(T.a) }, T.a)).status, 200);
  const bill = await call('/docs/bill', 'POST', { contact_id: c.body.id, issue_date: t, due_date: t, post: true, lines: [{ description: 'aluguel', qty: 1, unit_price: 50000 }] }, T.a);
  assert.equal(bill.status, 200, JSON.stringify(bill.body));
  const accrual = await call(`/reports/pnl?from=${y}-01-01&to=${t}`, 'GET', undefined, T.a);
  const cash = await call(`/reports/pnl?from=${y}-01-01&to=${t}&basis=cash`, 'GET', undefined, T.a);
  assert.equal(accrual.body.basis, 'accrual'); assert.equal(cash.body.basis, 'cash');
  assert.equal(accrual.body.totalIncome, 100000); assert.equal(cash.body.totalIncome, 40000);
  assert.equal(accrual.body.totalOpex, 50000); assert.equal(cash.body.totalOpex, 0);
  // paga a conta: a despesa passa a contar no caixa
  assert.equal((await call(`/doc/${bill.body.id}/payments`, 'POST', { date: t, amount: 50000, account_id: await bankId(T.a) }, T.a)).status, 200);
  assert.equal((await call(`/reports/pnl?from=${y}-01-01&to=${t}&basis=cash`, 'GET', undefined, T.a)).body.totalOpex, 50000);
});

test('pacote do contador: ZIP com balancete, balanço, resultados, razão e arquivos para QuickBooks e Xero', async () => {
  const ck = await call(`/accountant/checks?from=${y}-01-01&to=${t}`, 'GET', undefined, T.a);
  assert.equal(ck.status, 200); assert.equal(ck.body.debitsEqualCredits, true); assert.equal(ck.body.balanceSheetBalances, true);
  const r = await call(`/accountant/pack.zip?from=${y}-01-01&to=${t}`, 'GET', undefined, T.a);
  assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /zip/); assert.match(r.headers.get('content-disposition'), /co-a-accountant-/);
  const files = zipEntries(r.buf);
  for (const f of ['README.txt', 'trial_balance.csv', 'balance_sheet.csv', 'profit_and_loss_accrual.csv', 'profit_and_loss_cash.csv', 'general_ledger.csv', 'chart_of_accounts.csv', 'quickbooks_accounts.csv', 'quickbooks_journal.csv', 'xero_manual_journal.csv']) assert.ok(files[f], `falta ${f}`);
  assert.match(files['README.txt'], /debits = credits: YES/);
  assert.match(files['profit_and_loss_cash.csv'], /cash basis/); assert.match(files['profit_and_loss_cash.csv'], /Total income,400\.00/);
  assert.match(files['profit_and_loss_accrual.csv'], /Total income,1000\.00/);
  assert.match(files['quickbooks_journal.csv'], /^﻿Journal No\.,Journal Date,Account Name,Debits,Credits/);
  // cada lançamento do QuickBooks fecha (débitos = créditos)
  const qb = files['quickbooks_journal.csv'].trim().split('\r\n').slice(1).map((l) => l.split(','));
  const byNo = {}; for (const l of qb) byNo[l[0]] = (byNo[l[0]] || 0) + Math.round(Number(l[3] || 0) * 100) - Math.round(Number(l[4] || 0) * 100);
  assert.ok(Object.values(byNo).every((v) => v === 0), 'cada lançamento fecha');
  assert.match(files['quickbooks_accounts.csv'], /Accounts receivable \(A\/R\)/);
  // a soma da coluna *Amount do Xero dá zero
  const xs = files['xero_manual_journal.csv'].trim().split('\r\n').slice(1).map((l) => Math.round(Number(l.split(',')[5]) * 100));
  assert.equal(xs.reduce((s, v) => s + v, 0), 0);
  assert.equal((await call(`/accountant/pack.zip?from=${t}&to=${y}-01-01`, 'GET', undefined, T.a)).status, t === `${y}-01-01` ? 200 : 400, 'período invertido é recusado');
});

let invId, partnerContactInA;
test('grupo: cada empresa vira contato na outra', async () => {
  assert.equal((await call('/group', 'POST', { name: 'Holding' }, T.a)).status, 200);
  const inv = await call('/group/invite', 'POST', {}, T.a);
  assert.equal((await call('/group/join', 'POST', { code: inv.body.code }, T.b)).status, 200);
  const ca = (await call('/contacts', 'GET', undefined, T.a)).body.find((c) => c.group_slug === T.b.split('.')[0]);
  const cb = (await call('/contacts', 'GET', undefined, T.b)).body.find((c) => c.group_slug === T.a.split('.')[0]);
  assert.ok(ca && cb, 'contatos do grupo criados nos dois lados'); assert.equal(ca.name, 'Co B'); assert.equal(cb.name, 'Co A');
  partnerContactInA = ca.id;
});

test('fatura de A para B vira conta a pagar em B, com contas Intercompany', async () => {
  const r = await call('/docs/invoice', 'POST', { contact_id: partnerContactInA, issue_date: t, due_date: t, post: true, lines: [{ description: 'Servidor e IA — novembro', qty: 1, unit_price: 120000, tax_rate: 10 }] }, T.a);
  assert.equal(r.status, 200, JSON.stringify(r.body)); invId = r.body.id;
  assert.ok(r.body.group?.number, JSON.stringify(r.body.group)); assert.equal(r.body.group.company, 'Co B'); assert.equal(r.body.group.total, 132000);
  const bills = (await call('/docs/bill', 'GET', undefined, T.b)).body;
  assert.equal(bills.length, 1); assert.equal(bills[0].total, 132000); assert.equal(bills[0].contact_name, 'Co A'); assert.equal(bills[0].status, 'open');
  const billDoc = (await call(`/doc/${bills[0].id}`, 'GET', undefined, T.b)).body;
  assert.equal(billDoc.group.company, 'Co A'); assert.equal(billDoc.group.kind, 'invoice');
  const accB = await accounts(T.b), accA = await accounts(T.a);
  assert.ok(billDoc.lines.every((l) => /Intercompany/.test(accB.find((a) => a.id === l.account_id).name)), 'despesa na conta Intercompany');
  const ledgerA = (await call(`/reports/pnl?from=${y}-01-01&to=${t}`, 'GET', undefined, T.a)).body;
  assert.ok(ledgerA.income.some((x) => /Intercompany/.test(x.name) && x.balance === 120000), 'receita na conta Intercompany');
  assert.ok(accA.some((a) => a.subtype === 'intercompany' && a.type === 'income'));
  // repetir a sincronização não duplica
  assert.equal((await call(`/doc/${invId}/group-sync`, 'POST', {}, T.a)).status, 200);
  assert.equal((await call('/docs/bill', 'GET', undefined, T.b)).body.length, 1);
});

test('consolidado do grupo tira a receita e a despesa entre as empresas', async () => {
  const g = await call(`/group/reports/pnl?from=${y}-01-01&to=${t}`, 'GET', undefined, T.a);
  assert.equal(g.status, 200, JSON.stringify(g.body));
  assert.equal(g.body.eliminated.income, 120000); assert.equal(g.body.eliminated.expense, 132000); // inclui o imposto sobre vendas que A cobrou de B (despesa real de B)
});

test('B paga: A vê na fatura; com pagamento, editar a fatura não mexe na conta de B; anular tira a conta', async () => {
  const bill = (await call('/docs/bill', 'GET', undefined, T.b)).body[0];
  const p = await call(`/doc/${bill.id}/payments`, 'POST', { date: t, amount: 50000, account_id: await bankId(T.b) }, T.b);
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const a1 = (await call(`/doc/${invId}`, 'GET', undefined, T.a)).body;
  assert.equal(a1.group.paid, 50000); assert.equal(a1.group.paidDate, t); assert.equal(a1.paid, 0, 'A não registra o recebimento sozinho (o banco de A confirma)');
  // A muda o valor: a conta de B já tem pagamento, então fica como está e A vê o aviso
  const e = await call(`/doc/${invId}`, 'PUT', { contact_id: partnerContactInA, issue_date: t, due_date: t, post: true, lines: [{ description: 'Servidor e IA — novembro', qty: 1, unit_price: 150000, tax_rate: 10 }] }, T.a);
  assert.equal(e.status, 200, JSON.stringify(e.body)); assert.match(e.body.group.error, /already has payments/);
  assert.equal((await call(`/doc/${bill.id}`, 'GET', undefined, T.b)).body.total, 132000);
  // B tira o pagamento; a próxima sincronização atualiza a conta
  const payId = (await call(`/doc/${bill.id}`, 'GET', undefined, T.b)).body.payments[0].id;
  assert.equal((await call(`/payments/${payId}`, 'DELETE', undefined, T.b)).status, 200);
  const s = await call(`/doc/${invId}/group-sync`, 'POST', {}, T.a);
  assert.equal(s.body.group.error, null); assert.equal(s.body.group.total, 165000);
  assert.equal((await call(`/doc/${bill.id}`, 'GET', undefined, T.b)).body.total, 165000);
  // A anula a fatura: a conta de B é anulada
  const v = await call(`/doc/${invId}/void`, 'POST', {}, T.a);
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.equal((await call(`/doc/${bill.id}`, 'GET', undefined, T.b)).body.status, 'void');
  assert.equal(v.body.group?.number ?? null, null);
});

test('fatura para cliente comum não cria nada em outra empresa', async () => {
  const before = (await call('/docs/bill', 'GET', undefined, T.b)).body.length;
  const c = await call('/contacts', 'POST', { kind: 'customer', name: 'Cliente comum' }, T.a);
  const r = await call('/docs/invoice', 'POST', { contact_id: c.body.id, issue_date: t, due_date: t, post: true, lines: [{ description: 'x', qty: 1, unit_price: 1000 }] }, T.a);
  assert.equal(r.status, 200); assert.equal(r.body.group, null);
  assert.equal((await call('/docs/bill', 'GET', undefined, T.b)).body.length, before);
});

test.after(() => { server.close(); mock.close(); });
