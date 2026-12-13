// Assistente com lista de tarefas por área: confere sozinho, faz ao marcar, pede confirmação antes do que muda os livros,
// nunca envia nada para fora, respeita o plano e as permissões.
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.FLUXO_DB = ':memory:';
delete process.env.ANTHROPIC_API_KEY;
const { app } = await import('../src/index.js');
const { get, run } = await import('../src/db.js');
const acc = await import('../src/accounting.js');
const bank = await import('../src/banking.js');
const ai = await import('../src/aiAssist.js');
const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}/api`;
const call = async (p, method = 'GET', body, tk = '') => {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(tk ? { authorization: `Bearer ${tk}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const A = (code) => get('SELECT id FROM accounts WHERE code=?', code).id;
let reply = null;
const fake = { messages: { create: async (req) => ({ content: [{ type: 'tool_use', name: req.tools[0].name, input: typeof reply === 'function' ? reply(req) : reply }], usage: { input_tokens: 10, output_tokens: 10 } }) } };
const P = acc.today().slice(0, 7);
const item = (c, key) => c.items.find((i) => i.key === key);
let owner = '', cust = 0;

test('lista do mês: áreas, itens conferidos pelo sistema e itens bloqueados pelo plano', async () => {
  owner = (await call('/setup', 'POST', { name: 'Dono', email: 'o@x.com', password: 'senha1234', plan: 'free', lang: 'en', demo: false })).body.token;
  await call('/plan', 'PUT', { plan: 'free' }, owner);
  let c = (await call(`/assistant?period=${P}`, 'GET', undefined, owner)).body;
  assert.ok(c.items.length >= 12, JSON.stringify(c).slice(0, 300));
  assert.equal(item(c, 'bank_ai').status, 'locked', 'sem IA no plano Free');
  assert.equal((await call('/assistant/run', 'POST', { period: P, key: 'bank_ai' }, owner)).status, 402);
  await call('/plan', 'PUT', { plan: 'business' }, owner);
  c = (await call(`/assistant?period=${P}`, 'GET', undefined, owner)).body;
  assert.notEqual(item(c, 'bank_ai').status, 'locked');
  assert.equal(item(c, 'drafts').status, 'done', 'sem rascunho = feito');
  assert.equal((await call(`/assistant?period=2026-13`, 'GET', undefined, owner)).status, 400);
  assert.equal((await call(`/assistant?period=${P}&area=sales`, 'GET', undefined, owner)).body.items.every((i) => i.area === 'sales'), true);
});

test('emitir rascunhos: primeiro mostra o que vai acontecer; só emite com o confirmar', async () => {
  cust = (await call('/contacts', 'POST', { kind: 'customer', name: 'Cliente X', email: 'x@cliente.test' }, owner)).body.id;
  const d = await call('/docs/invoice', 'POST', { contact_id: cust, issue_date: acc.today(), due_date: acc.today(), post: false, lines: [{ description: 'serviço', qty: 1, unit_price: 50000 }] }, owner);
  assert.equal(d.body.status, 'draft');
  let c = (await call(`/assistant?period=${P}`, 'GET', undefined, owner)).body;
  assert.equal(item(c, 'drafts').status, 'todo'); assert.equal(item(c, 'drafts').detail, 1);
  const pv = await call('/assistant/run', 'POST', { period: P, key: 'drafts' }, owner);
  assert.equal(pv.body.needsConfirm, true); assert.equal(pv.body.preview.vars[0], 1);
  assert.equal(get('SELECT status FROM docs WHERE id=?', d.body.id).status, 'draft', 'a prévia não muda nada');
  const r = await call('/assistant/run', 'POST', { period: P, key: 'drafts', confirm: true }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.result.vars[0], 1);
  assert.equal(get('SELECT status FROM docs WHERE id=?', d.body.id).status, 'sent');
  assert.equal(get("SELECT COUNT(*) AS n FROM doc_emails").n ?? 0, 0, 'nada foi enviado por e-mail');
  c = r.body.checklist; assert.equal(item(c, 'drafts').status, 'done'); assert.match(item(c, 'drafts').last.message, /invoices issued/);
});

test('cobrar atrasados: escreve a mensagem, mas não envia; sem IA lista as faturas', async () => {
  run("UPDATE docs SET due_date='2026-01-01', issue_date='2026-01-01' WHERE type='invoice'");
  ai.setClientForTests(null);
  let r = await call('/assistant/run', 'POST', { period: P, key: 'overdue' }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.result.data.drafts.length, 1); assert.equal(r.body.result.data.drafts[0].source, 'none');
  ai.setClientForTests(fake);
  reply = { subject: 'Invoice reminder', body: 'Hi, invoice for $500.00 is open. {link}' };
  r = await call('/assistant/run', 'POST', { period: P, key: 'overdue' }, owner);
  assert.equal(r.body.result.data.drafts[0].source, 'ai'); assert.match(r.body.result.data.drafts[0].body, /\$500\.00/);
  assert.equal(get("SELECT status FROM docs WHERE type='invoice'").status, 'sent', 'a fatura continua igual');
});

test('banco: IA sugere categorias; aceitar pede confirmação e só então lança', async () => {
  bank.importTxns(A('1010'), [{ date: `${P}-02`, description: 'ADOBE SYSTEMS', amount: -5499 }, { date: `${P}-03`, description: 'XYZ', amount: -2000 }]);
  const pend = () => get("SELECT COUNT(*) AS n FROM bank_txns WHERE status='pending'").n;
  assert.equal(pend(), 2);
  reply = (req) => ({ suggestions: JSON.parse(req.messages[0].content[0].text.split('\n').slice(1).join('\n')).transactions.map((t) => ({ id: t.id, account_id: t.description === 'ADOBE SYSTEMS' ? A('6300') : null, confidence: t.description === 'ADOBE SYSTEMS' ? 'high' : 'low' })) });
  const r = await call('/assistant/run', 'POST', { period: P, key: 'bank_ai' }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.result.vars[0], 1);
  assert.equal(pend(), 2, 'sugerir não lança nada');
  const pv = await call('/assistant/run', 'POST', { period: P, key: 'bank_accept' }, owner);
  assert.equal(pv.body.needsConfirm, true); assert.equal(pv.body.preview.data.txns.length, 1);
  const ok = await call('/assistant/run', 'POST', { period: P, key: 'bank_accept', confirm: true }, owner);
  assert.equal(ok.body.result.vars[0], 1); assert.equal(pend(), 1);
  const c = ok.body.checklist; assert.equal(item(c, 'bank_accept').status, 'done'); assert.equal(item(c, 'bank_rest').status, 'todo');
});

test('itens marcados à mão, abrir tela e fechar o mês só quando estiver pronto', async () => {
  let c = (await call('/assistant/tick', 'POST', { period: P, key: 'ar_review', done: true }, owner)).body;
  assert.equal(item(c, 'ar_review').status, 'done'); assert.equal(item(c, 'ar_review').tick.done_by, 'Dono');
  c = (await call('/assistant/tick', 'POST', { period: P, key: 'ar_review', done: false }, owner)).body;
  assert.equal(item(c, 'ar_review').status, 'todo');
  assert.equal((await call('/assistant/tick', 'POST', { period: P, key: 'drafts', done: true }, owner)).status, 400, 'item do sistema não se marca à mão');
  assert.equal((await call('/assistant/run', 'POST', { period: P, key: 'bills_due' }, owner)).status, 400, 'pagar conta é na tela, não no assistente');
  const pv = await call('/assistant/run', 'POST', { period: P, key: 'close_month' }, owner);
  assert.equal(pv.body.needsConfirm, true); assert.match(pv.body.preview.message, /Not ready/);
  const no = await call('/assistant/run', 'POST', { period: P, key: 'close_month', confirm: true }, owner);
  assert.equal(no.status, 409, 'não fecha o mês com itens abertos');
  assert.equal((await call('/assistant/run', 'POST', { period: P, key: 'nope' }, owner)).status, 404);
});

test('quem só lê vê a lista, mas não roda nada', async () => {
  const u = await call('/users', 'POST', { name: 'Leitor', email: 'l@x.com', password: 'senha1234', role: 'viewer' }, owner);
  assert.equal(u.status, 200, JSON.stringify(u.body));
  const tk = (await call('/login', 'POST', { email: 'l@x.com', password: 'senha1234' })).body.token;
  assert.equal((await call(`/assistant?period=${P}`, 'GET', undefined, tk)).status, 200);
  assert.equal((await call('/assistant/run', 'POST', { period: P, key: 'recurring' }, tk)).status, 403);
  assert.equal((await call('/assistant/tick', 'POST', { period: P, key: 'ar_review', done: true }, tk)).status, 403);
});

test.after(() => server.close());
