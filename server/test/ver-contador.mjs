// Passeio no navegador: regime de caixa, pacote do contador e fatura entre empresas do grupo (computador e celular).
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
process.env.FLUXO_DB = ':memory:'; process.env.FLUXO_MULTI = '1'; process.env.FLUXO_ALLOW_MANUAL_PLAN = '1'; process.env.APP_URL = 'http://localhost';
const OUT = process.argv[2];
const acc = await import('../src/accounting.js');
const { app } = await import('../src/index.js');
const server = app.listen(0); const base = `http://127.0.0.1:${server.address().port}`;
const call = async (p, m = 'GET', b, tk) => { const r = await fetch(`${base}/api${p}`, { method: m, headers: { 'content-type': 'application/json', ...(tk ? { authorization: `Bearer ${tk}` } : {}) }, body: b ? JSON.stringify(b) : undefined }); return r.json(); };
const T = {};
for (const k of ['a', 'b']) { T[k] = (await call('/setup', 'POST', { company_name: k === 'a' ? 'Impact Digital LLC' : 'Coursewright LLC', name: k, email: `${k}@x.test`, password: 'senha1234', lang: 'pt' })).token; await call('/plan', 'PUT', { plan: 'business', payroll: false }, T[k]); }
await call('/group', 'POST', { name: 'Holding' }, T.a);
const code = (await call('/group/invite', 'POST', {}, T.a)).code; await call('/group/join', 'POST', { code }, T.b);
await call('/group', 'GET', undefined, T.a);
const t = acc.today();
const cB = (await call('/contacts', 'GET', undefined, T.a)).find((c) => c.group_slug);
const inv = await call('/docs/invoice', 'POST', { contact_id: cB.id, issue_date: t, due_date: t, post: true, lines: [{ description: 'Servidor, IA e desenvolvimento — dezembro', qty: 1, unit_price: 250000 }] }, T.a);
const bills = await call('/docs/bill', 'GET', undefined, T.b);
const bank = (await call('/accounts/lookup', 'GET', undefined, T.b)).find((a) => a.code === '1010').id;
await call(`/doc/${bills[0].id}/payments`, 'POST', { date: t, amount: 100000, account_id: bank }, T.b);
const erros = [];
const browser = await chromium.launch();
for (const [nome, opts] of [['computador', { viewport: { width: 1280, height: 900 } }], ['celular', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }]]) {
  const ctx = await browser.newContext({ ...opts, locale: 'pt-BR' });
  await ctx.addInitScript((tk) => localStorage.setItem('fluxo_token', tk), T.a);
  const p = await ctx.newPage(); p.on('pageerror', (e) => erros.push(nome + ': ' + e.message));
  const larg = async (n) => { const w = await p.evaluate(() => [document.documentElement.scrollWidth, innerWidth]); if (w[0] > w[1] + 1) erros.push(`${n}: rola de lado ${w}`); };
  await p.goto(`${base}/document/${inv.id}`); await p.waitForSelector('[data-testid="group-notice"]', { timeout: 15000 }).catch(() => erros.push(nome + ': sem aviso do grupo'));
  await p.waitForTimeout(400); await larg('fatura ' + nome); await p.screenshot({ path: `${OUT}/1-fatura-grupo-${nome}.png`, fullPage: false });
  await p.goto(`${base}/reports/pnl`); await p.waitForSelector('[data-testid="pnl-basis"]', { timeout: 15000 }).catch(() => erros.push(nome + ': sem regime'));
  await p.selectOption('[data-testid="pnl-basis"]', 'cash'); await p.waitForTimeout(700); await larg('dre ' + nome);
  await p.screenshot({ path: `${OUT}/2-resultado-caixa-${nome}.png`, fullPage: true });
  if (!(await p.$('[data-testid="accountant-pack"]'))) erros.push(nome + ': sem botão do pacote');
  await p.goto(`${base}/customers`); await p.waitForSelector('[data-testid="group-contact"]', { timeout: 15000 }).catch(() => erros.push(nome + ': sem selo do contato do grupo')); await p.screenshot({ path: `${OUT}/4-contatos-${nome}.png` });
  await ctx.close();
}
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, locale: 'pt-BR' });
await ctx.addInitScript((tk) => localStorage.setItem('fluxo_token', tk), T.b);
const p = await ctx.newPage(); await p.goto(`${base}/document/${bills[0].id}`); await p.waitForSelector('[data-testid="group-notice"]', { timeout: 15000 }).catch(() => erros.push('conta B sem aviso'));
await p.waitForTimeout(400); await p.screenshot({ path: `${OUT}/3-conta-a-pagar-na-outra-empresa.png` });
await browser.close(); server.close();
if (erros.length) { console.error('ERROS:\n' + erros.join('\n')); process.exit(1); }
console.log('passeio ok'); process.exit(0);
