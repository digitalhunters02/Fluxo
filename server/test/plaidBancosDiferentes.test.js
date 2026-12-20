// Teto de bancos DIFERENTES por empresa (pedido do Jadson, 20/12/2026).
//
// O BURACO QUE ISTO FECHA: o limite do plano contava só o que estava ligado AGORA, e desligar APAGAVA
// a linha de plaid_items. Dava para ligar o banco do cliente A, puxar o histórico, desligar, ligar o do
// cliente B, e repetir sem fim — uma assinatura só, e cada ligação dessas é um item que a Plaid cobra
// do dono. Agora o registro nunca some: religar um banco que a empresa já usou é livre, banco inédito
// gasta vaga, e acima do teto é barrado com uma mensagem que diz PARA ONDE ir.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

let n = 0;
const mock = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
    const body = b ? JSON.parse(b) : {};
    const send = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url === '/link/token/create') return send(200, { link_token: 'link-x', expiration: 'x' });
    // cada ligação é um item diferente, como na Plaid de verdade
    if (req.url === '/item/public_token/exchange') { n++; return send(200, { access_token: `access-${n}`, item_id: `item-${n}` }); }
    // conta com máscara própria por acesso: a checagem de "mesmo banco já ligado" não atrapalha
    if (req.url === '/accounts/get') return send(200, { accounts: [{ account_id: `a-${body.access_token}`, name: 'Checking', mask: String(body.access_token).replace(/\D/g, ''), type: 'depository', subtype: 'checking', balances: { current: 10, available: 10, iso_currency_code: 'USD' } }] });
    if (req.url === '/transactions/sync') return send(200, { added: [], modified: [], removed: [], next_cursor: 'c0', has_more: false });
    if (req.url === '/item/remove') return send(200, { request_id: 'r' });
    send(404, { error_code: 'NOT_FOUND', error_message: req.url });
  });
});
await new Promise((r) => mock.listen(0, r));
process.env.FLUXO_DB = ':memory:';
process.env.PLAID_CLIENT_ID = 'cid'; process.env.PLAID_SECRET = 'sec'; process.env.PLAID_BASE_URL = `http://127.0.0.1:${mock.address().port}`;
delete process.env.FLUXO_FOLGA_BANCOS;

const { get } = await import('../src/db.js');
const { app } = await import('../src/index.js');
const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}/api`;
let token = '';
const call = async (path, method = 'GET', body, tk = token) => {
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(tk ? { authorization: `Bearer ${tk}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const ligar = (banco) => call('/plaid/exchange', 'POST', { public_token: 'p-' + banco, institution: { name: banco, institution_id: 'ins_' + banco } });
const desligarTodos = async () => {
  for (const i of (await call('/plaid/overview')).body.connections || []) assert.equal((await call(`/plaid/items/${i.item_id}`, 'DELETE')).status, 200, 'desligar ' + i.item_id);
};

test.after(() => { server.close(); mock.close(); });

test('configuração: plano Essentials, 2 bancos ligados, 4 diferentes', async () => {
  const s = await call('/setup', 'POST', { name: 'Dono', email: 'o@x.com', password: 'senha1234', plan: 'essentials', lang: 'en' }, '');
  token = s.body.token;
  assert.equal(s.status, 200);
  assert.equal((await call('/plaid/overview')).body.limit, 2);
});

test('o limite de bancos LIGADOS continua valendo, e a mensagem diz para onde subir', async () => {
  assert.equal((await ligar('chase')).status, 200);
  assert.equal((await ligar('ally')).status, 200);
  const r = await ligar('wells');
  assert.equal(r.status, 402);
  assert.match(r.body.error || r.body.message || JSON.stringify(r.body), /reached your limit of 2 bank/);
  assert.match(r.body.error || r.body.message || JSON.stringify(r.body), /Upgrade to the Plus plan/);
});

test('desligar NÃO apaga o histórico', async () => {
  await desligarTodos();
  assert.equal(get('SELECT COUNT(*) AS n FROM plaid_items').n, 0);
  assert.equal(get('SELECT COUNT(*) AS n FROM plaid_bank_log').n, 2, 'os 2 continuam no registro');
});

test('religar um banco que já usou é livre e não gasta vaga', async () => {
  assert.equal((await ligar('chase')).status, 200);
  assert.equal(get('SELECT COUNT(*) AS n FROM plaid_bank_log').n, 2, 'continua 2 bancos diferentes');
  assert.equal(get("SELECT vezes AS n FROM plaid_bank_log WHERE institution_id='ins_chase'").n, 2);
  await desligarTodos();
});

test('banco inédito gasta vaga até o teto (2 do plano + folga de 2)', async () => {
  assert.equal((await ligar('wells')).status, 200, '3o diferente');
  assert.equal((await ligar('citi')).status, 200, '4o diferente');
  assert.equal(get('SELECT COUNT(*) AS n FROM plaid_bank_log').n, 4);
  await desligarTodos();
});

test('o 5o banco diferente é barrado, e a Plaid não fica com o item', async () => {
  const r = await ligar('pnc');
  assert.equal(r.status, 402);
  const msg = r.body.error || r.body.message || JSON.stringify(r.body);
  assert.match(msg, /already connected 4 different banks/);
  assert.match(msg, /[Rr]econnecting a bank you have used before is always allowed/);
  assert.match(msg, /Upgrade to the Plus plan/);
  assert.equal(get('SELECT COUNT(*) AS n FROM plaid_bank_log').n, 4, 'o barrado não entrou no registro');
  assert.equal(get('SELECT COUNT(*) AS n FROM plaid_items').n, 0, 'não ficou banco ligado');
});

test('mesmo barrado, religar um banco conhecido continua funcionando', async () => {
  assert.equal((await ligar('ally')).status, 200);
  await desligarTodos();
});

test('plano maior, teto maior', async () => {
  await call('/plan', 'PUT', { plan: 'plus' }); // 5 ligados -> 7 diferentes
  assert.equal((await ligar('pnc')).status, 200, '5o diferente agora cabe');
  for (const b of ['usbank', 'truist']) assert.equal((await ligar(b)).status, 200, b);
  assert.equal(get('SELECT COUNT(*) AS n FROM plaid_bank_log').n, 7);
  await desligarTodos();
  const r = await ligar('regions');
  assert.equal(r.status, 402, '8o barrado no Plus');
  assert.match(r.body.error || JSON.stringify(r.body), /Upgrade to the Advanced plan/);
});

test('Business e Enterprise não têm limite de banco: o teto não se aplica a eles', async () => {
  // Achado em 20/12/2026: no Fluxo os dois planos de cima têm bank_connections SEM limite
  // (LIMITS.bank_connections não os lista, e limitFor devolve null = sem limite). Então nem o limite
  // de ligados nem o de bancos diferentes valem ali. Decisão de preço do Jadson, registrada aqui para
  // ninguém "consertar" isso por engano achando que é falha.
  await call('/plan', 'PUT', { plan: 'enterprise' });
  assert.equal((await call('/plaid/overview')).body.limit, null, 'Enterprise sem limite');
  assert.equal((await ligar('sem-limite-1')).status, 200);
  assert.equal((await ligar('sem-limite-2')).status, 200);
  await desligarTodos();
});

test('do Advanced o caminho é o Business, porque lá o banco é sem limite', async () => {
  await call('/plan', 'PUT', { plan: 'advanced' }); // 15 ligados -> 17 diferentes
  let i = 0;
  while (get('SELECT COUNT(*) AS n FROM plaid_bank_log').n < 17) {
    assert.equal((await ligar('x' + ++i)).status, 200, 'enchendo ate 17');
    if (get('SELECT COUNT(*) AS n FROM plaid_items').n >= 15) await desligarTodos();
  }
  await desligarTodos();
  const r = await ligar('ultimo');
  assert.equal(r.status, 402);
  const msg = r.body.error || JSON.stringify(r.body);
  assert.match(msg, /already connected 17 different banks/);
  assert.match(msg, /Upgrade to the Business plan/);
});
