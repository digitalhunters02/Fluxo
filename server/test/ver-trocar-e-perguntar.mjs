// Passeio no navegador: trocar de empresa pelo menu (criar empresa nova e abrir) e o botão "Pergunte ao Fluxo" (com IA de mentira e sem IA).
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');
process.env.FLUXO_DB = ':memory:'; process.env.FLUXO_MULTI = '1'; process.env.FLUXO_ALLOW_MANUAL_PLAN = '1'; process.env.APP_URL = 'http://localhost';
delete process.env.ANTHROPIC_API_KEY;
const OUT = process.argv[2];
const ai = await import('../src/aiAssist.js');
const { app } = await import('../src/index.js');
const server = app.listen(0); const base = `http://127.0.0.1:${server.address().port}`;
const call = async (p, m = 'GET', b, tk) => { const r = await fetch(`${base}/api${p}`, { method: m, headers: { 'content-type': 'application/json', ...(tk ? { authorization: `Bearer ${tk}` } : {}) }, body: b ? JSON.stringify(b) : undefined }); return r.json(); };
const tk = (await call('/setup', 'POST', { company_name: 'Impact Digital LLC', name: 'Jadson', email: 'a@x.test', password: 'senha1234', lang: 'pt' })).token;
await call('/plan', 'PUT', { plan: 'business', payroll: false }, tk);
const c = await call('/contacts', 'POST', { kind: 'customer', name: 'Cliente Exemplo' }, tk);
await call('/docs/invoice', 'POST', { contact_id: c.id, issue_date: '2026-01-05', due_date: '2026-01-20', post: true, lines: [{ description: 'Projeto', qty: 1, unit_price: 120000 }] }, tk);
let ids = [];
ai.setClientForTests({ messages: { create: async (req) => { const txt = req.messages[0].content[0].text; ids = JSON.parse(txt.split('\n')[0].replace('Allowed links (JSON): ', '')).map((l) => l.id);
  return { content: [{ type: 'tool_use', name: 'answer', input: { answer: 'Na Impact Digital LLC há 1 fatura atrasada de $1,200.00 (Cliente Exemplo, vencida em 20/01). A Quotefield LLC ainda não tem pendências com valor.', links: [ids.find((i) => i.includes('/document/'))] } }], usage: { input_tokens: 1, output_tokens: 1 } }; } } });
const erros = [];
const browser = await chromium.launch();
for (const [nome, opts] of [['computador', { viewport: { width: 1280, height: 900 } }], ['celular', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }]]) {
  const ctx = await browser.newContext({ ...opts, locale: 'pt-BR' });
  await ctx.addInitScript((k) => { if (!localStorage.getItem('fluxo_token')) localStorage.setItem('fluxo_token', k); localStorage.setItem('fluxo_lang', 'pt'); }, tk);
  const p = await ctx.newPage(); p.on('pageerror', (e) => erros.push(nome + ': ' + e.message));
  const larg = async (n) => { const w = await p.evaluate(() => [document.documentElement.scrollWidth, innerWidth]); if (w[0] > w[1] + 1) erros.push(`${n}: rola de lado ${w}`); };
  await p.goto(`${base}/`); await p.waitForSelector('[data-testid="ask-fluxo"]', { timeout: 15000 }).catch(() => erros.push(nome + ': sem botão de IA'));
  if (nome === 'celular') await p.click('button[aria-controls="sidebar"]');
  await p.waitForSelector('[data-testid="company-switcher"]', { timeout: 10000 }).catch(() => erros.push(nome + ': sem seletor'));
  await p.click('[data-testid="company-switcher"]'); await p.waitForTimeout(200);
  await p.screenshot({ path: `${OUT}/t1-menu-${nome}.png` });
  if (nome === 'computador') {
    await p.click('[data-testid="add-company"]');
    await p.fill('input[placeholder]', 'Quotefield LLC'); await p.fill('input[type=password]', 'senha1234');
    await p.screenshot({ path: `${OUT}/t2-adicionar.png` });
    await p.click('[data-testid="add-company-submit"]');
    await p.waitForSelector('[data-testid="open-new-company"]', { timeout: 10000 }).catch(() => erros.push('sem empresa criada'));
    await p.screenshot({ path: `${OUT}/t3-criada.png` });
    await p.click('[data-testid="open-new-company"]'); await p.waitForTimeout(1500);
    const nomeAgora = await p.textContent('[data-testid="company-switcher"]').catch(() => '');
    if (!/Quotefield/.test(nomeAgora)) erros.push('não trocou para a Quotefield: ' + nomeAgora);
    await p.click('[data-testid="company-switcher"]'); await p.waitForTimeout(200);
    await p.screenshot({ path: `${OUT}/t4-trocada.png` });
    await p.click('text=Impact Digital LLC'); await p.waitForTimeout(1500);
  } else { await p.keyboard.press('Escape'); await p.click('[aria-label="Fechar"]').catch(() => {}); }
  await p.goto(`${base}/`); await p.waitForSelector('[data-testid="ask-fluxo"]');
  await p.click('[data-testid="ask-fluxo"]'); await p.waitForSelector('[data-testid="ask-panel"]');
  await larg('painel ' + nome); await p.screenshot({ path: `${OUT}/t5-painel-${nome}.png` });
  await p.click('text=O que está pendente hoje?');
  await p.waitForSelector('[data-testid="ask-answer"]', { timeout: 10000 }).catch(() => erros.push(nome + ': sem resposta'));
  await p.waitForTimeout(300); await larg('resposta ' + nome); await p.screenshot({ path: `${OUT}/t6-resposta-${nome}.png` });
  if (nome === 'computador') {
    ai.setClientForTests(null);
    await p.fill('input[aria-label="Sua pergunta"]', 'Quem está me devendo?'); await p.press('input[aria-label="Sua pergunta"]', 'Enter');
    await p.waitForFunction(() => document.querySelectorAll('[data-testid="ask-answer"]').length === 2, null, { timeout: 10000 }).catch(() => erros.push('sem 2ª resposta'));
    await p.waitForTimeout(300); await p.screenshot({ path: `${OUT}/t7-sem-ia.png` });
    await p.click('[data-testid="ask-answer"] button:has-text("FAT-")').catch(() => erros.push('sem link da fatura'));
    await p.waitForTimeout(800); if (!/\/document\//.test(p.url())) erros.push('link não abriu a fatura: ' + p.url());
  }
  await ctx.close();
}
await browser.close(); server.close();
console.log(erros.length ? 'ERROS:\n' + erros.join('\n') : 'OK sem erros');
