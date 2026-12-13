// Passeio no navegador: aba Utah (aviso de contratação, imposto retido, seguro-desemprego), ficha do funcionário com o link do portal,
// portal do funcionário (holerite, W-4, férias) e aprovação das férias. Computador e celular.
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
process.env.FLUXO_DB = ':memory:'; process.env.APP_URL = 'http://localhost';
const OUT = process.argv[2];
const acc = await import('../src/accounting.js');
const { get } = await import('../src/db.js');
const { app } = await import('../src/index.js');
const server = app.listen(0); const base = `http://127.0.0.1:${server.address().port}`;
const call = async (p, m = 'GET', b, tk) => { const r = await fetch(`${base}/api${p}`, { method: m, headers: { 'content-type': 'application/json', ...(tk ? { authorization: `Bearer ${tk}` } : {}) }, body: b ? JSON.stringify(b) : undefined }); return r.json(); };
const tk = (await call('/setup', 'POST', { company_name: 'Coursewright LLC', name: 'Jadson', email: 'a@x.test', password: 'senha1234', plan: 'advanced', lang: 'pt' })).token;
await call('/payroll/settings', 'PUT', { employer: { employer_ein: '12-3456789', employer_name: 'Coursewright LLC', employer_address: '1 Main St', employer_city: 'Lehi', employer_state: 'UT', employer_zip: '84043' } }, tk);
await call('/payroll/utah/settings', 'PUT', { suta_rate: 1.2, wh_account: '12345678901WTH' }, tk);
const t = acc.today(), y = t.slice(0, 4);
const emp = await call('/payroll/employees', 'POST', { name: 'Jadson Owner', hire_date: acc.addDays(t, -40), pay_basis: 'year', pay_rate: 6_000_000, frequency: 'monthly', filing_status: 'married', tax_id: '123-45-6789', address: '9 Elm St', city: 'Lehi', state: 'UT', zip: '84043', pto_accrual: 8 }, tk);
const bankId = (await call('/banking/accounts', 'GET', undefined, tk)).find((a) => a.subtype === 'bank').id;
acc.postEntry({ date: `${y}-01-01`, memo: 'seed', lines: [{ account_id: bankId, debit: 90_000_000 }, { account_id: get("SELECT id FROM accounts WHERE code='3000'").id, credit: 90_000_000 }] });
for (const m of ['10', '11']) { const r = await call('/payroll/runs', 'POST', { type: 'regular', period_start: `${y}-${m}-01`, period_end: `${y}-${m}-28`, pay_date: `${y}-${m}-28`, lines: [{ employee_id: emp.id }] }, tk); await call(`/payroll/runs/${r.id}/finalize`, 'POST', { paid_from_id: bankId }, tk); }
const erros = [];
const browser = await chromium.launch();
let portal = '';
for (const [nome, opts] of [['computador', { viewport: { width: 1280, height: 900 } }], ['celular', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }]]) {
  const ctx = await browser.newContext({ ...opts, locale: 'pt-BR' });
  await ctx.addInitScript((k) => { localStorage.setItem('fluxo_token', k); localStorage.setItem('fluxo_lang', 'pt'); }, tk);
  const p = await ctx.newPage(); p.on('pageerror', (e) => erros.push(nome + ': ' + e.message)); p.on('dialog', (d) => d.accept());
  const larg = async (n) => { const w = await p.evaluate(() => [document.documentElement.scrollWidth, innerWidth]); if (w[0] > w[1] + 1) erros.push(`${n}: rola de lado ${w}`); };
  await p.goto(`${base}/payroll/utah`); await p.waitForSelector('[data-testid="utah-tab"]', { timeout: 15000 }).catch(() => erros.push(nome + ': sem aba Utah'));
  await p.waitForTimeout(400); await larg('utah ' + nome); await p.screenshot({ path: `${OUT}/u1-utah-${nome}.png`, fullPage: true });
  if (nome === 'computador') {
    await p.click(`[data-testid="mark-ut_wh-${y}-Q4"]`).catch(() => erros.push('sem botão marcar Q4'));
    await p.waitForSelector('[data-testid="filed-save"]', { timeout: 5000 }).catch(() => {});
    await p.screenshot({ path: `${OUT}/u2-marcar.png` }); await p.keyboard.press('Escape');
    await p.goto(`${base}/payroll/employees`); await p.click('text=Editar'); await p.waitForSelector('[data-testid="portal-card"]', { timeout: 8000 }).catch(() => erros.push('sem cartão do portal'));
    await p.click('[data-testid="portal-create"]'); await p.waitForTimeout(600);
    portal = await p.inputValue('input[aria-label="Link do portal"]').catch(() => '');
    if (!/\/e\/[a-f0-9]{48}$/.test(portal)) erros.push('link do portal: ' + portal);
    await p.screenshot({ path: `${OUT}/u3-ficha.png`, fullPage: true });
  }
  const path = portal.replace(/^https?:\/\/[^/]+/, '');
  await p.goto(`${base}${path}`); await p.waitForSelector('[data-testid="employee-portal"]', { timeout: 15000 }).catch(() => erros.push(nome + ': sem portal'));
  await p.waitForTimeout(300); await larg('portal ' + nome); await p.screenshot({ path: `${OUT}/u4-portal-${nome}.png`, fullPage: true });
  await p.click('text=Holerites').catch(() => {}); await p.locator('[data-testid="employee-portal"] li button').first().click();
  await p.waitForSelector('[data-testid="stub"]', { timeout: 8000 }).catch(() => erros.push(nome + ': sem holerite'));
  await larg('holerite ' + nome); await p.screenshot({ path: `${OUT}/u5-holerite-${nome}.png`, fullPage: true });
  if (nome === 'computador') {
    await p.click('text=Voltar'); await p.click('[role="tab"]:has-text("W-4")');
    await p.selectOption('select >> nth=1', 'head').catch(() => {});
    await p.check('text=Sob as penas de perjúrio'); await p.fill('input[autocomplete="name"]', 'Jadson Owner'); await p.click('[data-testid="w4-sign"]'); await p.waitForTimeout(600);
    if (!get('SELECT w4_signed_at FROM employees WHERE id=?', emp.id).w4_signed_at) erros.push('W-4 não assinou');
    await p.screenshot({ path: `${OUT}/u6-w4.png`, fullPage: true });
    await p.click('[role="tab"]:has-text("Férias")'); await p.fill('input[type=date] >> nth=0', acc.addDays(t, 5)); await p.fill('input[type=date] >> nth=1', acc.addDays(t, 5));
    await p.click('[data-testid="pto-send"]'); await p.waitForTimeout(600); await p.screenshot({ path: `${OUT}/u7-ferias.png`, fullPage: true });
  }
  await ctx.close();
}
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'pt-BR' });
await ctx.addInitScript((k) => { localStorage.setItem('fluxo_token', k); localStorage.setItem('fluxo_lang', 'pt'); }, tk);
const p = await ctx.newPage(); p.on('pageerror', (e) => erros.push('aprovar: ' + e.message));
await p.goto(`${base}/payroll/time-off`); await p.waitForSelector('text=Aprovar', { timeout: 10000 }).catch(() => erros.push('sem pedido de férias'));
await p.click('text=Aprovar'); await p.waitForTimeout(600); await p.screenshot({ path: `${OUT}/u8-aprovado.png` });
if (get("SELECT status FROM pto_requests").status !== 'approved') erros.push('férias não aprovadas');
await browser.close(); server.close();
console.log(erros.length ? 'ERROS:\n' + erros.join('\n') : 'OK sem erros');
