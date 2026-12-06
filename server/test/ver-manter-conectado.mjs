// Passeio: "Manter conectado" marcado por padrão (fica no aparelho), desmarcado (sai ao fechar) e o "Atualizar agora".
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
process.env.FLUXO_DB = ':memory:'; process.env.FLUXO_MULTI = '1'; process.env.FLUXO_ALLOW_MANUAL_PLAN = '1';
const OUT = process.argv[2];
const { app } = await import('../src/index.js');
const server = app.listen(0); const base = `http://127.0.0.1:${server.address().port}`;
await fetch(`${base}/api/setup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ company_name: 'Impact Digital LLC', name: 'J', email: 'j@x.test', password: 'senha1234', lang: 'pt' }) });
const erros = [];
const browser = await chromium.launch();
for (const keep of [true, false]) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, locale: 'pt-BR' });
  await ctx.addInitScript(() => localStorage.setItem('fluxo_lang', 'pt'));
  const p = await ctx.newPage(); p.on('pageerror', (e) => erros.push(e.message));
  await p.goto(base); await p.waitForSelector('[data-testid="remember-me"]');
  if (!(await p.isChecked('[data-testid="remember-me"]'))) erros.push('não vem marcado');
  if (keep) await p.screenshot({ path: `${OUT}/m1-login.png`, fullPage: true });
  if (!keep) await p.uncheck('[data-testid="remember-me"]');
  await p.fill('input[type=email]', 'j@x.test'); await p.fill('input[type=password]', 'senha1234'); await p.click('button:has-text("Entrar")');
  await p.waitForSelector('[data-testid="ask-fluxo"]', { timeout: 10000 }).catch(() => erros.push('não entrou'));
  const where = await p.evaluate(() => ({ local: !!localStorage.getItem('fluxo_token'), session: !!sessionStorage.getItem('fluxo_token') }));
  if (keep && !(where.local && !where.session)) erros.push('marcado: ' + JSON.stringify(where));
  if (!keep && !(where.session && !where.local)) erros.push('desmarcado: ' + JSON.stringify(where));
  await p.reload(); await p.waitForSelector('[data-testid="ask-fluxo"]', { timeout: 10000 }).catch(() => erros.push('caiu ao recarregar ' + keep));
  if (keep) {
    await p.goto(`${base}/?atualizar=1`); await p.waitForSelector('[data-testid="remember-me"]', { timeout: 10000 }).catch(() => erros.push('atualizar não voltou ao login'));
    if (await p.evaluate(() => !!localStorage.getItem('fluxo_token'))) erros.push('atualizar não limpou o login');
  }
  await ctx.close();
}
await browser.close(); server.close();
console.log(erros.length ? 'ERROS:\n' + erros.join('\n') : 'OK sem erros');
