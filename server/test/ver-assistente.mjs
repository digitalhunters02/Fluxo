// Passeio no navegador do Assistente (lista de tarefas): página inteira, bloco recolhível nas telas e o "confirmar" (computador e celular).
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
process.env.FLUXO_DB = ':memory:'; process.env.FLUXO_MULTI = '1'; process.env.FLUXO_ALLOW_MANUAL_PLAN = '1'; process.env.APP_URL = 'http://localhost';
delete process.env.ANTHROPIC_API_KEY;
const OUT = process.argv[2];
const acc = await import('../src/accounting.js');
const bank = await import('../src/banking.js');
const tenants = await import('../src/tenants.js');
const { get } = await import('../src/db.js');
const { app } = await import('../src/index.js');
const server = app.listen(0); const base = `http://127.0.0.1:${server.address().port}`;
const call = async (p, m = 'GET', b, tk) => { const r = await fetch(`${base}/api${p}`, { method: m, headers: { 'content-type': 'application/json', ...(tk ? { authorization: `Bearer ${tk}` } : {}) }, body: b ? JSON.stringify(b) : undefined }); return r.json(); };
const tk = (await call('/setup', 'POST', { company_name: 'Impact Digital LLC', name: 'Jadson', email: 'a@x.test', password: 'senha1234', lang: 'pt' })).token;
await call('/plan', 'PUT', { plan: 'business', payroll: false }, tk);
const t = acc.today();
const c = await call('/contacts', 'POST', { kind: 'customer', name: 'Cliente Exemplo' }, tk);
await call('/docs/invoice', 'POST', { contact_id: c.id, issue_date: t, due_date: t, post: false, lines: [{ description: 'Consultoria', qty: 1, unit_price: 80000 }] }, tk);
await call('/docs/invoice', 'POST', { contact_id: c.id, issue_date: '2026-01-05', due_date: '2026-01-20', post: true, lines: [{ description: 'Projeto', qty: 1, unit_price: 120000 }] }, tk);
tenants.inTenant(tk.split('.')[0], () => bank.importTxns(get("SELECT id FROM accounts WHERE code='1010'").id, [{ date: t, description: 'ADOBE', amount: -5499 }]));
const erros = [];
const browser = await chromium.launch();
for (const [nome, opts] of [['computador', { viewport: { width: 1280, height: 900 } }], ['celular', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }]]) {
  const ctx = await browser.newContext({ ...opts, locale: 'pt-BR' });
  await ctx.addInitScript((k) => { localStorage.setItem('fluxo_token', k); localStorage.setItem('fluxo_lang', 'pt'); }, tk);
  const p = await ctx.newPage(); p.on('pageerror', (e) => erros.push(nome + ': ' + e.message));
  const larg = async (n) => { const w = await p.evaluate(() => [document.documentElement.scrollWidth, innerWidth]); if (w[0] > w[1] + 1) erros.push(`${n}: rola de lado ${w}`); };
  await p.goto(`${base}/assistant`); await p.waitForSelector('[data-testid="task-drafts"]', { timeout: 15000 }).catch(() => erros.push(nome + ': sem lista'));
  await p.waitForTimeout(400); await larg('assistente ' + nome); await p.screenshot({ path: `${OUT}/a1-assistente-${nome}.png`, fullPage: true });
  if (nome === 'computador') {
    await p.click('[data-testid="task-drafts"] input[type=checkbox]');
    await p.waitForSelector('[data-testid="assistant-confirm"]', { timeout: 10000 }).catch(() => erros.push('sem confirmar'));
    await p.screenshot({ path: `${OUT}/a2-confirmar.png` });
    await p.click('[data-testid="assistant-confirm"]');
    await p.waitForSelector('[data-testid="result-drafts"]', { timeout: 10000 }).catch(() => erros.push('sem resultado'));
    await p.click('[data-testid="task-overdue"] input[type=checkbox]');
    await p.waitForSelector('[data-testid="result-overdue"]', { timeout: 10000 }).catch(() => erros.push('sem resultado da cobrança'));
    await p.waitForTimeout(300); await p.screenshot({ path: `${OUT}/a3-depois.png`, fullPage: true });
  }
  await p.goto(`${base}/invoices`); await p.waitForSelector('[data-testid="checklist-sales"]', { timeout: 15000 }).catch(() => erros.push(nome + ': sem bloco em Faturas'));
  await p.click('[data-testid="checklist-sales"] button[aria-expanded]'); await p.waitForTimeout(300); await larg('faturas ' + nome);
  await p.screenshot({ path: `${OUT}/a4-faturas-${nome}.png` });
  await p.goto(`${base}/banking`); await p.waitForSelector('[data-testid="checklist-banking"]', { timeout: 15000 }).catch(() => erros.push(nome + ': sem bloco no Banco'));
  await ctx.close();
}
await browser.close(); server.close();
if (erros.length) { console.error('ERROS:\n' + erros.join('\n')); process.exit(1); }
console.log('passeio ok'); process.exit(0);
