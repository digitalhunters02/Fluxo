// Remessa de 24/12/2026 — o que esta suíte prova no Fluxo, cada item com controle negativo:
//
//   1) PAREAMENTO por código de 6 dígitos (POST /api/v1/pair): o CRM troca o código pela chave de
//      escrita. Antes só existia chave colada à mão — e chave colada à mão acaba em print de tela.
//   2) PAGAMENTO IDEMPOTENTE: reenviar o mesmo pagamento (externalId, ou a referência) devolve o
//      que já existe. Antes a retentativa do CRM batia em "Amount is larger than the open balance",
//      e o operador ia baixar à mão, duplicando o recebimento.
//   3) TETO DE BANCOS: conferido já na criação do link-token, e duas conexões ao mesmo tempo não
//      furam o limite (trava por empresa, lock.js).
//   4) BANCO SEM institution_id gasta vaga vitalícia pelo NOME normalizado. Antes não gastava
//      nenhuma, e o limite que existe para não pagar item à toa na Plaid podia ser furado à vontade.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const espera = (ms) => new Promise((r) => setTimeout(r, ms));

let itens = 0;
let atrasoTroca = 0;
const mock = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => (b += c)); req.on('end', async () => {
    const body = b ? JSON.parse(b) : {};
    const send = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url === '/link/token/create') return send(200, { link_token: 'link-x', expiration: 'x' });
    if (req.url === '/item/public_token/exchange') { if (atrasoTroca) await espera(atrasoTroca); itens++; return send(200, { access_token: `access-${itens}`, item_id: `item-${itens}` }); }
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

const { get, all } = await import('../src/db.js');
const { app } = await import('../src/index.js');
const server = app.listen(0);
const raiz = `http://127.0.0.1:${server.address().port}`;
const base = `${raiz}/api`;
let token = '';
const call = async (path, method = 'GET', body, tk = token) => {
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(tk ? { authorization: `Bearer ${tk}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const v1 = async (path, method = 'GET', body, key) => {
  const r = await fetch(`${raiz}/api/v1${path}`, { method, headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const parear = (body) => fetch(`${raiz}/api/v1/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

test.after(() => { server.close(); mock.close(); });

const DONO = 'dono@exemplo.test';
let chave = '';

test('configuração: plano Advanced (tem API e 15 bancos)', async () => {
  const s = await call('/setup', 'POST', { name: 'Dono', email: DONO, password: 'senha1234', plan: 'advanced', lang: 'en' }, '');
  assert.equal(s.status, 200, JSON.stringify(s.body));
  token = s.body.token;
});

test('1) pareamento de 6 dígitos troca o código por uma chave de escrita', async () => {
  // A ORDEM AQUI IMPORTA. O limitador de tentativas (auth.js) corta em 10 por 15 minutos por IP, e
  // isso é MENOS que os 5 erros por código vezes a quantidade de códigos — ou seja, o limitador
  // entra antes. Então as provas vêm das que gastam menos chamadas para as que gastam mais, e a do
  // próprio limitador fica por último, de propósito.

  // (a) 5 erros queimam o código, mesmo antes de vencer e mesmo com o código certo depois
  const g1 = await call('/integrations/pair-code', 'POST', { label: 'BuildFlow' });
  assert.equal(g1.status, 200, JSON.stringify(g1.body));
  const c1 = g1.body.code;
  assert.match(c1, /^\d{6}$/);
  const falso = String((Number(c1) + 7) % 1000000).padStart(6, '0');
  for (let i = 0; i < 5; i++) assert.equal((await parear({ email: DONO, code: falso })).status, 400);
  assert.equal((await parear({ email: DONO, code: c1 })).status, 400, 'depois de 5 erros nem o código CERTO entra');

  // (b) o código só vale JUNTO COM O E-MAIL da conta (6 dígitos sozinhos seriam adivinháveis)
  const g2 = await call('/integrations/pair-code', 'POST', { label: 'Parcel' });
  const c2 = g2.body.code;
  assert.equal((await parear({ email: 'outro@exemplo.test', code: c2 })).status, 400, 'o e-mail errado não vale nem com o código certo');

  // (c) caso bom: devolve a chave, e ela FUNCIONA na API
  const ok = await parear({ email: DONO, code: c2, name: 'Parcel' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.ok(ok.body.key.startsWith('flx_live_'), ok.body.key);
  assert.equal(ok.body.product, 'fluxo');
  chave = ok.body.key;
  const me = await v1('/me', 'GET', undefined, chave);
  assert.equal(me.status, 200, JSON.stringify(me.body));
  assert.equal(me.body.product, 'fluxo');

  // (d) uso único: o mesmo código não serve de novo
  assert.equal((await parear({ email: DONO, code: c2 })).status, 400, 'código já usado não pode valer duas vezes');

  // (e) e o limitador de tentativas existe mesmo: insistir passa a dar 429, não 400
  let viu429 = false;
  for (let i = 0; i < 8 && !viu429; i++) viu429 = (await parear({ email: DONO, code: '000000' })).status === 429;
  assert.ok(viu429, 'quem fica chutando código tem de bater no limitador');
});

test('2) registrar pagamento é idempotente (externalId e, na falta dele, a referência)', async () => {
  const cli = await v1('/customers', 'POST', { name: 'Cliente da API', externalId: 'crm-1' }, chave);
  assert.equal(cli.status, 201, JSON.stringify(cli.body));
  const fat = await v1('/invoices', 'POST', { customerExternalId: 'crm-1', lines: [{ description: 'Serviço', qty: 1, unitPriceCents: 50000 }], externalId: 'inv-1' }, chave);
  assert.equal(fat.status, 201, JSON.stringify(fat.body));
  const id = fat.body.invoice.id;
  assert.equal(fat.body.invoice.balanceCents, 50000);

  // primeiro envio: baixa a fatura inteira
  const p1 = await v1(`/invoices/${id}/payments`, 'POST', { amountCents: 50000, externalId: 'pay-1' }, chave);
  assert.equal(p1.status, 201, JSON.stringify(p1.body));
  assert.equal(p1.body.invoice.balanceCents, 0);

  // retentativa do CRM, exatamente igual: 200 com o que já existe, NÃO 400
  const p2 = await v1(`/invoices/${id}/payments`, 'POST', { amountCents: 50000, externalId: 'pay-1' }, chave);
  assert.equal(p2.status, 200, `DEFEITO ANTIGO: dava 400 "larger than the open balance" (${JSON.stringify(p2.body)})`);
  assert.equal(p2.body.duplicate, true);
  assert.equal(p2.body.invoice.balanceCents, 0);
  assert.equal(get('SELECT COUNT(*) AS n FROM payments WHERE doc_id=?', id).n, 1, 'um pagamento só, nunca dois');

  // CONTROLE NEGATIVO: sem chave nenhuma, continua barrando o que é de verdade demais
  const p3 = await v1(`/invoices/${id}/payments`, 'POST', { amountCents: 50000 }, chave);
  assert.equal(p3.status, 400, 'pagamento sem chave de idempotência e acima do saldo continua recusado');

  // a `reference` serve de chave quando o CRM não manda externalId
  const fat2 = await v1('/invoices', 'POST', { customerExternalId: 'crm-1', lines: [{ description: 'Outro', qty: 1, unitPriceCents: 10000 }], externalId: 'inv-2' }, chave);
  const id2 = fat2.body.invoice.id;
  assert.equal((await v1(`/invoices/${id2}/payments`, 'POST', { amountCents: 10000, reference: 'REF-99' }, chave)).status, 201);
  const r2 = await v1(`/invoices/${id2}/payments`, 'POST', { amountCents: 10000, reference: 'REF-99' }, chave);
  assert.equal(r2.status, 200);
  assert.equal(r2.body.duplicate, true);
  assert.equal(get('SELECT COUNT(*) AS n FROM payments WHERE doc_id=?', id2).n, 1);
});

test('2b) a mesma referência em outra fatura, ou em outra parcela, é OUTRO pagamento', async () => {
  const nova = async (ext, cents) => (await v1('/invoices', 'POST', { customerExternalId: 'crm-1', lines: [{ description: 'S', qty: 1, unitPriceCents: cents }], externalId: ext }, chave)).body.invoice.id;
  const pagar = (id, corpo) => v1(`/invoices/${id}/payments`, 'POST', corpo, chave);
  const [a, b] = [await nova('ref-a', 30000), await nova('ref-b', 40000)];

  assert.equal((await pagar(a, { amountCents: 30000, reference: 'Zelle' })).status, 201);
  const outra = await pagar(b, { amountCents: 40000, reference: 'Zelle' });
  assert.equal(outra.status, 201, `DEFEITO ANTIGO: dava "duplicate" e o pagamento sumia (${JSON.stringify(outra.body)})`);
  assert.equal(outra.body.invoice.id, b);
  assert.equal(outra.body.invoice.balanceCents, 0);

  // parcelas: outra data ou outro valor contam; reenvio igual não
  const c = await nova('ref-c', 90000);
  const p = { amountCents: 30000, reference: 'Zelle', date: '2026-12-01' };
  assert.equal((await pagar(c, p)).status, 201);
  assert.equal((await pagar(c, p)).body.duplicate, true);
  assert.equal((await pagar(c, { ...p, date: '2026-12-15' })).status, 201);
  assert.equal((await pagar(c, { ...p, amountCents: 20000 })).status, 201);
  assert.equal(get('SELECT paid FROM docs WHERE id=?', c).paid, 80000);
  // reenvio no dia seguinte, com o saldo já menor que o valor: não falha nem baixa de novo
  const tarde = await pagar(c, { ...p, date: '2026-12-16' });
  assert.equal(tarde.status, 200, JSON.stringify(tarde.body));
  assert.equal(get('SELECT paid FROM docs WHERE id=?', c).paid, 80000);

  // externalId repetido em OUTRA fatura: erro claro, nunca um "duplicate" que esconde dinheiro
  assert.equal((await pagar(c, { amountCents: 10000, externalId: 'pay-1' })).status, 409);
});

test('3) o teto de bancos é conferido já no link-token, e duas conexões juntas não o furam', async () => {
  // Advanced = 15 bancos; para medir o teto sem ligar 15, aperta o plano para Essentials (2).
  const { setSetting } = await import('../src/db.js');
  setSetting('plan', 'essentials');
  assert.equal((await call('/plaid/overview')).body.limit, 2);

  // duas conexões ao MESMO tempo, com a Plaid lenta de propósito: é o atraso que faz elas se sobreporem
  atrasoTroca = 500;
  const antes = get('SELECT COUNT(*) AS n FROM plaid_items').n;
  await Promise.all([
    call('/plaid/exchange', 'POST', { public_token: 'pa', institution: { name: 'Banco A', institution_id: 'ins_a' } }),
    call('/plaid/exchange', 'POST', { public_token: 'pb', institution: { name: 'Banco B', institution_id: 'ins_b' } }),
  ]);
  atrasoTroca = 0;
  assert.equal(get('SELECT COUNT(*) AS n FROM plaid_items').n, antes + 2, 'duas cabem no plano de 2');

  // cheio: o link-token agora recusa ANTES de abrir a janela da Plaid (antes só o exchange recusava,
  // depois de a pessoa já ter digitado a senha do banco e de a conexão já existir na Plaid)
  const lt = await call('/plaid/link-token', 'POST', {});
  assert.equal(lt.status, 402, `DEFEITO ANTIGO: o link-token saía normalmente (${JSON.stringify(lt.body)})`);
  assert.equal(lt.body.feature, 'bank_connections');

  // CONTROLE POSITIVO: o modo de atualização (reconectar um banco que já existe) NÃO é barrado pelo
  // teto — senão quem estivesse no limite não conseguiria nem consertar a conexão que já tem.
  const item = get('SELECT item_id FROM plaid_items LIMIT 1').item_id;
  const up = await call('/plaid/link-token', 'POST', { item_id: item });
  assert.equal(up.status, 200, `reconectar tem de passar mesmo com o teto cheio (${JSON.stringify(up.body)})`);
});

test('4) banco sem institution_id gasta vaga vitalícia pelo nome normalizado', async () => {
  const { setSetting } = await import('../src/db.js');
  setSetting('plan', 'advanced'); // 15 ligados, 17 diferentes na vida
  const antes = get('SELECT COUNT(*) AS n FROM plaid_bank_log').n;

  // a Plaid nem sempre manda institution_id: aqui vem só o nome
  const r = await call('/plaid/exchange', 'POST', { public_token: 'p-sem-id', institution: { name: 'Banco Sem Id' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const depois = all('SELECT institution_id, institution_name FROM plaid_bank_log');
  assert.equal(depois.length, antes + 1, 'DEFEITO ANTIGO: sem institution_id não gravava NADA e a vaga saía de graça');
  const anotado = depois.find((x) => x.institution_id.startsWith('nome:'));
  assert.ok(anotado, `esperava uma chave por nome, veio: ${JSON.stringify(depois.map((x) => x.institution_id))}`);
  assert.equal(anotado.institution_id, 'nome:banco sem id', 'minúsculo, sem acento e sem pontuação');

  // e o MESMO banco de novo (mesmo nome, escrito diferente) não gasta uma segunda vaga
  await call(`/plaid/items/${get("SELECT item_id FROM plaid_items WHERE institution_name='Banco Sem Id'").item_id}`, 'DELETE');
  const r2 = await call('/plaid/exchange', 'POST', { public_token: 'p-sem-id-2', institution: { name: 'BANCO  SEM-ID' } });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.equal(get('SELECT COUNT(*) AS n FROM plaid_bank_log').n, antes + 1, 'religar o mesmo banco é livre, como no Rex');
  assert.equal(get("SELECT vezes AS v FROM plaid_bank_log WHERE institution_id='nome:banco sem id'").v, 2);
});

test('5) aviso de banco parado: quem merece o aviso, e quem não merece', async () => {
  const { run } = await import('../src/db.js');
  const plaid = await import('../src/plaid.js');
  const agora = Date.parse('2026-12-24T12:00:00Z');
  const ha = (dias) => new Date(agora - dias * 86400000).toISOString();

  // deixa só dois bancos no quadro, em estados conhecidos
  run('DELETE FROM plaid_items');
  run("INSERT INTO plaid_items(item_id,access_token_enc,institution_name,institution_id,status,last_sync,demo) VALUES('i-ok','x','Banco em dia','ins_ok','ok',?,0)", ha(1));
  run("INSERT INTO plaid_items(item_id,access_token_enc,institution_name,institution_id,status,last_sync,demo) VALUES('i-parado','x','Banco parado','ins_p','ok',?,0)", ha(9));
  run("INSERT INTO plaid_items(item_id,access_token_enc,institution_name,institution_id,status,last_sync,demo) VALUES('i-login','x','Banco pedindo senha','ins_l','login_required',?,0)", ha(1));
  // banco de DEMONSTRAÇÃO nunca entra: é falso, não fala com a Plaid e não custa nada
  run("INSERT INTO plaid_items(item_id,access_token_enc,institution_name,institution_id,status,last_sync,demo) VALUES('i-demo','x','Demo Bank','ins_demo','ok',?,1)", ha(30));

  const fora = plaid.bancosParados(agora).map((x) => `${x.item.item_id}:${x.motivo}`).sort();
  assert.deepEqual(fora, ['i-login:login_required', 'i-parado:parado'], `veio: ${JSON.stringify(fora)}`);

  // CONTROLE: quem já foi avisado HOJE não é avisado de novo (um por banco por dia)
  run("UPDATE plaid_items SET alert_last=? WHERE item_id='i-parado'", '2026-12-24');
  assert.deepEqual(plaid.bancosParados(agora).map((x) => x.item.item_id), ['i-login']);

  // CONTROLE: aviso de ontem não segura o de hoje
  run("UPDATE plaid_items SET alert_last=? WHERE item_id='i-parado'", '2026-12-23');
  assert.equal(plaid.bancosParados(agora).length, 2);

  run('DELETE FROM plaid_items');
});
