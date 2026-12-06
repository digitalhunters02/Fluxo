// Folha completa: imposto de Utah pela Pub. 14 (Rev. 04/26), W-4 inteiro, seguro-desemprego (DWS), aviso de contratação,
// prazos no Assistente, portal do funcionário (holerite, W-4 assinado, endereço, férias) e pedidos de férias.
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.FLUXO_DB = ':memory:';
const { get, setSetting } = await import('../src/db.js');
const st = await import('../src/stateTax.js');
const pay = await import('../src/payroll.js');
const acc = await import('../src/accounting.js');
const { app } = await import('../src/index.js');
const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}/api`;
let owner = '', viewer = '';
const call = async (p, method = 'GET', body, tk = owner) => {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(tk ? { authorization: `Bearer ${tk}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const buf = Buffer.from(await r.arrayBuffer());
  let json = {}; try { json = JSON.parse(buf.toString()); } catch { /* arquivo */ }
  return { status: r.status, body: json, buf, disp: r.headers.get('content-disposition') || '' };
};
const t = acc.today(), y = Number(t.slice(0, 4));
let empId, bankId, token = '';

test('Pub. 14: os exemplos 1, 2 e 3 da publicação', () => {
  assert.equal(st.utahWithholding(40_000, 'weekly', 'single'), 1_200);        // exemplo 1: US$ 12
  assert.equal(st.utahWithholding(260_000, 'biweekly', 'single'), 11_600);    // exemplo 2: US$ 116
  assert.equal(st.utahWithholding(120_000, 'semimonthly', 'married'), 1_800); // exemplo 3: US$ 18
  assert.equal(st.utahWithholding(10_000, 'weekly', 'single'), 0, 'salário baixo: a "base allowance" zera o imposto');
  const l = st.utahLines(400_000, 'monthly', 'married');
  assert.deepEqual([l.l2, l.l3, l.l5, l.l6, l.l7], [178, 81, 32, 49, 129]);
});

test('folha: Utah pela tabela; outro estado pela porcentagem; W-4 passo 2 retém mais', () => {
  const emp = { frequency: 'biweekly', filing_status: 'single', pay_basis: 'year', pay_rate: 6_760_000, state_pct: 3, work_state: 'UT', credits: 0, extra_withholding: 0 };
  const ut = pay.computeLine(emp, {}, { year: 2026 });
  assert.equal(ut.details.ee.find((x) => x.code === 'sit').amount, 11_600); assert.equal(ut.details.state, 'UT'); assert.equal(ut.details.state_method, 'table');
  const fl = pay.computeLine({ ...emp, work_state: 'CO' }, {}, { year: 2026 });
  assert.equal(fl.details.ee.find((x) => x.code === 'sit').amount, 7_800, '3% de US$ 2.600');
  const fit = (e) => e.details.ee.find((x) => x.code === 'fit')?.amount || 0;
  assert.ok(fit(pay.computeLine({ ...emp, w4_multiple_jobs: 1 }, {}, { year: 2026 })) > fit(ut), 'dois empregos');
  assert.ok(fit(pay.computeLine({ ...emp, w4_deductions: 1_000_000 }, {}, { year: 2026 })) < fit(ut), 'passo 4(b)');
  assert.ok(fit(pay.computeLine({ ...emp, w4_other_income: 1_000_000 }, {}, { year: 2026 })) > fit(ut), 'passo 4(a)');
  assert.equal(st.utahUiBase(2026), 5_070_000); assert.equal(st.utahUiBase(2027), 5_270_000);
});

test('empresa em Utah: funcionário novo, folha com férias acumulando e seguro-desemprego com teto', async () => {
  owner = (await call('/setup', 'POST', { name: 'Dono', email: 'o@x.com', password: 'senha1234', plan: 'advanced', lang: 'en' }, '')).body.token;
  assert.equal((await call('/users', 'POST', { name: 'Vê', email: 'v@x.com', password: 'senha1234', role: 'viewer' })).status, 200);
  viewer = (await call('/login', 'POST', { email: 'v@x.com', password: 'senha1234' }, '')).body.token;
  assert.equal((await call('/payroll/settings', 'PUT', { employer: { employer_ein: '12-3456789', employer_name: 'Acme LLC', employer_address: '1 Main St', employer_city: 'Lehi', employer_state: 'UT', employer_zip: '84043' } })).status, 200);
  assert.equal((await call('/payroll/utah/settings', 'PUT', { suta_rate: 1.2, wh_account: '12345678901WTH' })).status, 200);
  const e = await call('/payroll/employees', 'POST', { name: 'Maria J Silva', hire_date: acc.addDays(t, -30), pay_basis: 'year', pay_rate: 13_000_000, frequency: 'monthly', filing_status: 'married', tax_id: '123-45-6789',
    address: '9 Elm St', city: 'Provo', state: 'UT', zip: '84601', pto_accrual: 8, w4_multiple_jobs: false });
  assert.equal(e.status, 200, JSON.stringify(e.body)); empId = e.body.id;
  assert.equal(e.body.pto_accrual, 8); assert.equal(e.body.portal_token, undefined);
  bankId = (await call('/banking/accounts')).body.find((a) => a.subtype === 'bank').id;
  acc.postEntry({ date: `${y}-01-01`, memo: 'seed', lines: [{ account_id: bankId, debit: 900_000_000 }, { account_id: get("SELECT id FROM accounts WHERE code='3000'").id, credit: 900_000_000 }] });
  // 5 folhas mensais de US$ 10.833,33 = US$ 54.166 → passa do teto de US$ 50.700 (2026)
  for (const m of ['01', '02', '03', '04', '05']) {
    const r = await call('/payroll/runs', 'POST', { type: 'regular', period_start: `${y}-${m}-01`, period_end: `${y}-${m}-28`, pay_date: `${y}-${m}-28`, lines: [{ employee_id: empId }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await call(`/payroll/runs/${r.body.id}/finalize`, 'POST', { paid_from_id: bankId })).status, 200);
  }
  assert.equal(get('SELECT pto_balance FROM employees WHERE id=?', empId).pto_balance, 40, '8 horas por folha');
  const o = (await call(`/payroll/utah?year=${y}`)).body;
  assert.equal(o.utahEmployer, true);
  assert.equal(o.withholding.frequency, 'quarterly', 'menos de US$ 1.000 por mês');
  const q1 = o.withholding.items.find((i) => i.period === `${y}-Q1`);
  assert.ok(q1.amount > 0); assert.equal(q1.due, `${y}-04-30`); assert.equal(q1.payWithReturn, true);
  const ui2 = o.ui.find((q) => q.quarter === 2);
  assert.equal(ui2.totals.total, 2 * 1_083_333);
  assert.equal(ui2.totals.taxable, 5_070_000 - 3 * 1_083_333, 'só até o teto do ano');
  assert.equal(ui2.totals.excess, ui2.totals.total - ui2.totals.taxable);
  assert.equal(ui2.rows[0].ssn, '***-**-6789'); assert.equal(ui2.rows[0].tax_id, undefined);
});

test('lista de salários da DWS: só o dono, com "conferi"; marcar como feito dá baixa nos livros', async () => {
  assert.equal((await call('/payroll/utah/dws-csv', 'POST', { year: y, quarter: 1 })).status, 400, 'sem conferir');
  assert.equal((await call('/payroll/utah/dws-csv', 'POST', { year: y, quarter: 1, reviewed: true }, viewer)).status, 403);
  const f = await call('/payroll/utah/dws-csv', 'POST', { year: y, quarter: 1, reviewed: true });
  assert.equal(f.status, 200); assert.match(f.disp, /utah-dws-wage-list/);
  assert.match(f.buf.toString(), /^SSN,Last Name,First Name,Middle Name,Total Wages/); assert.match(f.buf.toString(), /123456789,Silva,Maria,J,32499\.99/);
  const before = (await call('/payroll/liabilities')).body.find((l) => l.component === 'sit').outstanding;
  const wh = (await call(`/payroll/utah?year=${y}`)).body.withholding.items.find((i) => i.period === `${y}-Q1`);
  const r = await call('/payroll/utah/filed', 'POST', { kind: 'ut_wh', period: `${y}-Q1`, done_date: `${y}-04-20`, confirmation: 'TAP-1', account_id: bankId, amount: wh.amount });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await call('/payroll/liabilities')).body.find((l) => l.component === 'sit').outstanding, before - wh.amount);
  assert.equal((await call('/payroll/utah/filed', 'POST', { kind: 'ut_wh', period: `${y}-Q1`, done_date: `${y}-04-20` })).status, 409);
  assert.equal((await call(`/payroll/utah/filed/ut_wh/${y}-Q1`, 'DELETE')).status, 400, 'tem pagamento nos livros');
  assert.equal((await call('/payroll/utah/filed', 'POST', { kind: 'ut_ui', period: `${y}-Q1`, done_date: `${y}-04-25` })).status, 200);
  assert.equal((await call(`/payroll/utah/filed/ut_ui/${y}-Q1`, 'DELETE')).status, 200);
});

test('aviso de contratação: aparece pendente, com prazo de 20 dias; marcar tira da lista do Assistente', async () => {
  let h = (await call(`/payroll/utah?year=${y}`)).body.newHires;
  assert.equal(h.pending, 1); assert.equal(h.rows[0].late, true); assert.deepEqual(h.employerMissing, []);
  const c = (await call(`/assistant?period=${t.slice(0, 7)}&area=payroll`)).body;
  assert.equal(c.items.find((i) => i.key === 'new_hire').status, 'todo');
  h = (await call(`/payroll/utah/new-hires/${empId}`, 'POST', { date: t })).body;
  assert.equal(h.pending, 0);
  assert.equal((await call(`/assistant?period=${t.slice(0, 7)}&area=payroll`)).body.items.find((i) => i.key === 'new_hire').status, 'done');
});

test('portal do funcionário: holerite, W-4 assinado, endereço, pedido de férias; o dono aprova; link cancelado para de valer', async () => {
  assert.equal((await call(`/payroll/employees/${empId}/portal`, 'POST', {}, viewer)).status, 403);
  token = (await call(`/payroll/employees/${empId}/portal`, 'POST')).body.token;
  assert.match(token, /^[a-f0-9]{48}$/);
  assert.ok(!(await call('/payroll/employees')).buf.toString().includes(token));
  assert.equal((await call('/payroll/employees')).body[0].has_portal, true);
  const p = await call(`/public/employee/${token}`, 'GET', undefined, '');
  assert.equal(p.status, 200, JSON.stringify(p.body)); assert.equal(p.body.employee.name, 'Maria J Silva'); assert.equal(p.body.employee.ssn, '***-**-6789');
  assert.equal(p.body.stubs.length, 5); assert.equal(p.body.pto.balance, 40); assert.equal(p.body.employee.bank_account_enc, undefined);
  const stub = (await call(`/public/employee/${token}/stub/${p.body.stubs[0].run_id}`, 'GET', undefined, '')).body;
  assert.equal(stub.gross, 1_083_333); assert.ok(stub.taxes.find((x) => x.code === 'sit').amount > 0); assert.equal(stub.ytd.gross, 5 * 1_083_333);
  assert.equal((await call(`/public/employee/${token}/w4`, 'POST', { status: 'single', signature: 'Maria J Silva' }, '')).status, 400, 'sem confirmar');
  const w = await call(`/public/employee/${token}/w4`, 'POST', { status: 'head', multiple_jobs: true, credits: 2000, other_income: 0, deductions: 0, extra_withholding: 25, signature: 'Maria J Silva', certify: true }, '');
  assert.equal(w.status, 200, JSON.stringify(w.body)); assert.equal(w.body.status, 'head'); assert.ok(w.body.signed_at);
  const e = get('SELECT filing_status, w4_multiple_jobs, credits, extra_withholding FROM employees WHERE id=?', empId);
  assert.deepEqual(e, { filing_status: 'single', w4_multiple_jobs: 1, credits: 200_000, extra_withholding: 2_500 });
  assert.equal((await call(`/public/employee/${token}/contact`, 'POST', { address: '10 Oak Ave', city: 'Orem', state: 'ut', zip: '84057', birth_date: '1990-05-01' }, '')).body.employee.city, 'Orem');
  const pto = await call(`/public/employee/${token}/time-off`, 'POST', { start_date: acc.addDays(t, 10), end_date: acc.addDays(t, 11), hours: 16, note: 'family' }, '');
  assert.equal(pto.status, 200); assert.equal(pto.body.pto.requests[0].status, 'pending');
  const big = await call(`/public/employee/${token}/time-off`, 'POST', { start_date: acc.addDays(t, 20), end_date: acc.addDays(t, 30), hours: 80 }, '');
  const list = (await call('/payroll/time-off')).body;
  assert.equal(list.length, 2);
  assert.equal((await call(`/assistant?period=${t.slice(0, 7)}&area=payroll`)).body.items.find((i) => i.key === 'time_off').status, 'todo');
  const small = list.find((r) => r.hours === 16), large = list.find((r) => r.hours === 80);
  assert.equal((await call(`/payroll/time-off/${small.id}`, 'POST', { decision: 'approved' })).status, 200);
  assert.equal(get('SELECT pto_balance FROM employees WHERE id=?', empId).pto_balance, 24);
  assert.equal((await call(`/payroll/time-off/${large.id}`, 'POST', { decision: 'approved' })).status, 409, 'saldo insuficiente');
  assert.equal((await call(`/payroll/time-off/${large.id}`, 'POST', { decision: 'denied' })).status, 200);
  assert.equal(big.status, 200);
  assert.equal((await call(`/payroll/employees/${empId}/portal`, 'DELETE')).status, 200);
  assert.equal((await call(`/public/employee/${token}`, 'GET', undefined, '')).status, 404);
  assert.equal((await call('/public/employee/abc', 'GET', undefined, '')).status, 404);
});

test('anular a folha desfaz as horas de férias acumuladas', async () => {
  const runs = (await call('/payroll/runs')).body;
  const before = get('SELECT pto_balance FROM employees WHERE id=?', empId).pto_balance;
  const last = runs.find((r) => r.status === 'final');
  const r = await call(`/payroll/runs/${last.id}/void`, 'POST');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(get('SELECT pto_balance FROM employees WHERE id=?', empId).pto_balance, before - 8);
});

test.after(() => server.close());
