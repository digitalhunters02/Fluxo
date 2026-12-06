// Trocar de empresa (um login para várias) e "Pergunte ao Fluxo" (IA que responde só com os números das empresas da pessoa).
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.FLUXO_DB = ':memory:'; process.env.FLUXO_MULTI = '1';
process.env.FLUXO_ALLOW_MANUAL_PLAN = '1';
process.env.OWNER_EMAILS = 'dono@plataforma.test';
delete process.env.ANTHROPIC_API_KEY;

const acc = await import('../src/accounting.js');
const tenants = await import('../src/tenants.js');
const db = await import('../src/db.js');
const ai = await import('../src/aiAssist.js');
const { app } = await import('../src/index.js');
const server = app.listen(0);
const root = `http://127.0.0.1:${server.address().port}`;
const call = async (p, method = 'GET', body, tk = '') => {
  const r = await fetch(`${root}/api${p}`, { method, headers: { 'content-type': 'application/json', ...(tk ? { authorization: `Bearer ${tk}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const T = {}, S = {};
const t = acc.today();
let reply = null;
const fake = { messages: { create: async (req) => ({ content: [{ type: 'tool_use', name: req.tools[0].name, input: typeof reply === 'function' ? reply(req) : reply }], usage: { input_tokens: 10, output_tokens: 10 } }) } };
async function company(key, email) {
  const r = await call('/setup', 'POST', { company_name: `Co ${key.toUpperCase()}`, name: key, email, password: 'senha1234', lang: 'en' });
  assert.equal(r.status, 200, JSON.stringify(r.body)); T[key] = r.body.token;
  S[key] = (await call('/me', 'GET', undefined, T[key])).body.tenant;
}
const companies = async (tk) => (await call('/me/companies', 'GET', undefined, tk)).body;

test('empresas de teste (o dono da plataforma com e-mail confirmado)', async () => {
  await company('a', 'dono@plataforma.test');
  await company('b', 'outra@pessoa.test');
  await company('d', 'cliente@pessoa.test');
  tenants.inTenant(S.a, () => db.run('UPDATE users SET email_verified_at=CURRENT_TIMESTAMP'));
  const c = await companies(T.a);
  assert.equal(c.enabled, true); assert.equal(c.companies.length, 1); assert.equal(c.current, S.a);
});

test('criar empresa nova de dentro da atual: pede a senha, liga os logins e o dono fica no plano mais alto', async () => {
  assert.equal((await call('/me/companies/new', 'POST', { company_name: 'Co C', password: 'errada123' }, T.a)).status, 401);
  const r = await call('/me/companies/new', 'POST', { company_name: 'Co C', password: 'senha1234' }, T.a);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.email, 'dono+co-c@plataforma.test'); S.c = r.body.slug;
  const list = await companies(T.a);
  assert.deepEqual(list.companies.map((x) => x.name).sort(), ['Co A', 'Co C']);
  const sw = await call('/me/switch', 'POST', { slug: S.c }, T.a);
  assert.equal(sw.status, 200, JSON.stringify(sw.body)); T.c = sw.body.token;
  const me = (await call('/me', 'GET', undefined, T.c)).body;
  assert.equal(me.tenant, S.c); assert.equal(me.role, 'owner');
  assert.equal(me.planInfo.plan, 'enterprise', 'a empresa nova do dono já nasce no topo');
  assert.equal((await companies(T.c)).companies.length, 2, 'a lista é a mesma vista da outra empresa');
});

test('outra pessoa que cria empresa nova fica no plano gratuito', async () => {
  const r = await call('/me/companies/new', 'POST', { company_name: 'Co E', password: 'senha1234' }, T.d);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const tk = (await call('/me/switch', 'POST', { slug: r.body.slug }, T.d)).body.token;
  assert.equal((await call('/me', 'GET', undefined, tk)).body.planInfo.plan, 'free');
});

test('ligar empresa que já existe: só com e-mail e senha certos; trocar só para empresa ligada', async () => {
  assert.equal((await call('/me/companies/link', 'POST', { email: 'outra@pessoa.test', password: 'xxxx1234' }, T.a)).status, 401);
  assert.equal((await call('/me/companies/link', 'POST', { email: 'ninguem@pessoa.test', password: 'senha1234' }, T.a)).status, 401);
  assert.equal((await call('/me/switch', 'POST', { slug: S.b }, T.a)).status, 404, 'ainda não ligada');
  assert.equal((await call('/me/switch', 'POST', { slug: S.d }, T.a)).status, 404, 'empresa de outra pessoa');
  const r = await call('/me/companies/link', 'POST', { email: 'outra@pessoa.test', password: 'senha1234' }, T.a);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await companies(T.a)).companies.length, 3);
  assert.equal((await companies(T.d)).companies.length, 2, 'as empresas da outra pessoa não mudam');
  assert.equal((await call('/me/switch', 'POST', { slug: S.b }, T.a)).status, 200);
});

test('desligar uma empresa da lista', async () => {
  assert.equal((await call(`/me/companies/${S.b}`, 'DELETE', undefined, T.a)).status, 200);
  assert.equal((await companies(T.a)).companies.length, 2);
  assert.equal((await call('/me/switch', 'POST', { slug: S.b }, T.a)).status, 404);
});

test('Pergunte ao Fluxo sem IA ligada: devolve as pendências prontas', async () => {
  const cust = (await call('/contacts', 'POST', { kind: 'customer', name: 'Cliente Atrasado' }, T.a)).body.id;
  const inv = await call('/docs/invoice', 'POST', { contact_id: cust, issue_date: '2026-01-02', due_date: '2026-01-10', post: true, lines: [{ description: 'serviço', qty: 1, unit_price: 123456 }] }, T.a);
  assert.equal(inv.status, 200, JSON.stringify(inv.body));
  ai.setClientForTests(null);
  const r = await call('/ai/ask', 'POST', { question: 'What is pending?' }, T.a);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.source, 'none'); assert.equal(r.body.reason, 'not_configured'); assert.equal(r.body.text, '');
  assert.equal(r.body.pending.length, 1); assert.equal(r.body.pending[0].overdue.v, 123456);
  assert.ok(r.body.pending[0].pending.some((i) => i.key === 'overdue'));
  assert.equal((await call('/ai/ask', 'POST', { question: '  ' }, T.a)).status, 400);
});

test('Pergunte ao Fluxo com IA: só valores dos fatos, links da lista, todas as empresas ligadas', async () => {
  ai.setClientForTests(fake);
  let seen = '';
  reply = (req) => { seen = req.messages[0].content[0].text; const ids = JSON.parse(seen.split('\n')[0].replace('Allowed links (JSON): ', '')).map((l) => l.id);
    return { answer: 'Co A has 1 overdue invoice of $1,234.56.', links: [ids.find((i) => i.includes('/document/')), '/hack', ids[0]] }; };
  const before = (await call('/ai/status', 'GET', undefined, T.a)).body.used;
  let r = await call('/ai/ask', 'POST', { question: 'What is pending in my companies?', scope: 'all' }, T.a);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.source, 'ai'); assert.match(r.body.text, /\$1,234\.56/);
  assert.equal(r.body.companies, 2, 'Co A e Co C');
  assert.match(seen, /Co C/); assert.doesNotMatch(seen, /Co B|Co D|Co E/, 'empresa desligada ou de outra pessoa não entra');
  assert.equal(r.body.links.length, 2); assert.ok(r.body.links.every((l) => l.slug && l.path.startsWith('/')));
  assert.equal((await call('/ai/status', 'GET', undefined, T.a)).body.used, before + 1, 'cada pergunta conta 1 uso');
  reply = { answer: 'You owe $999,999.00 in taxes.' };
  r = await call('/ai/ask', 'POST', { question: 'Taxes?' }, T.a);
  assert.equal(r.body.source, 'template', 'valor inventado derruba a resposta'); assert.equal(r.body.text, ''); assert.ok(r.body.pending.length);
  r = await call('/ai/ask', 'POST', { question: 'only here' }, T.a);
  assert.equal(r.body.companies, 1);
});

test('plano sem IA: não gasta, mostra a lista', async () => {
  assert.equal((await call('/plan', 'PUT', { plan: 'starter', payroll: false }, T.d)).status, 200);
  const r = await call('/ai/ask', 'POST', { question: 'What is pending?' }, T.d);
  assert.equal(r.status, 200); assert.equal(r.body.source, 'none'); assert.equal(r.body.reason, 'plan');
});

test.after(() => { ai.setClientForTests(null); server.close(); });
