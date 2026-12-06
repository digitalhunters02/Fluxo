import { useState } from 'react';
import { t } from '../i18n.jsx';
import { api, downloadPost } from '../api.js';
import { date, fromCents, money, today } from '../format.js';
import { Badge, Button, Card, ErrorBox, Field, Input, Loading, Modal, Select, Table, useAction, useLoad } from '../components/ui.jsx';
import { useAuth } from '../App.jsx';

// Folha completa: Utah (imposto estadual, seguro-desemprego e aviso de contratação), férias e portal do funcionário.
// O Fluxo calcula, prepara e lembra; quem envia e paga é a empresa, nos sites do estado (TAP e DWS).

const KIND = () => ({ ut_wh: t('Utah withholding return (TC-941)'), ut_wh_pay: t('Utah withholding payment'), ut_ui: t('Utah unemployment report (DWS)') });

/** Campos novos da ficha do funcionário (W-4 inteiro, estado onde trabalha, I-9, férias). */
export function EmployeeFullFields({ f, set }) {
  return (<>
    <div className="md:col-span-3 mt-2 text-sm font-semibold text-slate-700">{t('W-4, state and time off')}</div>
    <Field label={t('State where they work (2 letters)')} hint={t('Empty = the company state. Utah uses the official tax table.')}><Input maxLength={2} value={f.work_state || ''} onChange={set('work_state')} /></Field>
    <Field label={t('W-4 step 4(a): other income per year')}><Input inputMode="decimal" value={f.w4_other_income} onChange={set('w4_other_income')} /></Field>
    <Field label={t('W-4 step 4(b): deductions per year')}><Input inputMode="decimal" value={f.w4_deductions} onChange={set('w4_deductions')} /></Field>
    <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!!f.w4_multiple_jobs} onChange={set('w4_multiple_jobs')} /> {t('W-4 step 2: two jobs (box checked)')}</label>
    <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!!f.w4_head_of_household} onChange={set('w4_head_of_household')} /> {t('Head of household on the W-4')}</label>
    <Field label={t('Date of birth (optional)')}><Input type="date" value={f.birth_date || ''} onChange={set('birth_date')} /></Field>
    <Field label={t('Form I-9 checked on')} hint={t('You keep the I-9; it is not sent to anyone.')}><Input type="date" value={f.i9_done_at || ''} onChange={set('i9_done_at')} /></Field>
    <Field label={t('Time off earned per pay run (hours)')}><Input inputMode="decimal" value={f.pto_accrual} onChange={set('pto_accrual')} /></Field>
    <Field label={t('Time off balance (hours)')}><Input inputMode="decimal" value={f.pto_balance} onChange={set('pto_balance')} /></Field>
  </>);
}

/** Link do portal do funcionário: criar, copiar, trocar, cancelar. */
export function EmployeePortalCard({ emp, onChanged }) {
  const { can } = useAuth();
  const [run, busy] = useAction();
  const [link, setLink] = useState('');
  if (!emp?.id) return null;
  const make = async () => { const r = await run(() => api.post(`/payroll/employees/${emp.id}/portal`)); if (r) { setLink(`${window.location.origin}/e/${r.token}`); onChanged?.(); } };
  const revoke = async () => { if (!confirm(t('Cancel the link? The employee will not be able to open the portal until you create a new one.'))) return; const r = await run(() => api.del(`/payroll/employees/${emp.id}/portal`), t('Link cancelled')); if (r) { setLink(''); onChanged?.(); } };
  const copy = async () => { try { await navigator.clipboard.writeText(link); run(async () => true, t('Link copied')); } catch { window.prompt(t('Copy the link:'), link); } };
  return (
    <div className="rounded-lg border border-slate-200 p-3 md:col-span-3" data-testid="portal-card">
      <div className="mb-1 text-sm font-semibold text-slate-700">{t('Employee portal')}</div>
      <p className="text-xs text-slate-500">{t('A personal link (no password) where the employee sees pay stubs, fills and signs the W-4, updates the address and asks for time off. Send it only to them.')}</p>
      {link && <div className="mt-2 flex flex-wrap items-center gap-2"><input readOnly aria-label={t('Portal link')} value={link} onFocus={(e) => e.target.select()} className="field min-w-0 flex-1 text-xs" /><Button type="button" variant="ghost" onClick={copy}>{t('Copy link')}</Button></div>}
      {can('payroll', true) && <div className="mt-2 flex flex-wrap gap-2">
        <Button type="button" variant="ghost" disabled={busy} data-testid="portal-create" onClick={make}>{emp.has_portal || link ? t('Create a new link (the old one stops working)') : t('Create the link')}</Button>
        {(emp.has_portal || link) && <Button type="button" variant="ghost" disabled={busy} onClick={revoke}>{t('Cancel the link')}</Button>}
      </div>}
      {emp.w4_signed_at && <p className="mt-2 text-xs text-slate-500">{t('W-4 signed by the employee on {0}', [date(String(emp.w4_signed_at).slice(0, 10))])}</p>}
    </div>
  );
}

function MarkDone({ item, onClose, onDone }) {
  const { data: banks } = useLoad(() => api.get('/banking/accounts'));
  const [f, setF] = useState({ done_date: today(), confirmation: '', record: item.amount > 0, account_id: '' });
  const [run, busy] = useAction();
  const paysHere = item.kind !== 'ut_wh' || item.payWithReturn;
  const save = async () => {
    const record = paysHere && f.record && item.amount > 0;
    if (record && !f.account_id) return run(async () => { throw new Error(t('Choose the bank account the tax was paid from')); });
    const r = await run(() => api.post('/payroll/utah/filed', { kind: item.kind, period: item.period, done_date: f.done_date, confirmation: f.confirmation, amount: item.amount, account_id: record ? Number(f.account_id) : null }), t('Marked as done'));
    if (r) onDone();
  };
  return (
    <Modal title={KIND()[item.kind]} onClose={onClose} footer={<><Button variant="ghost" onClick={onClose}>{t('Cancel')}</Button><Button disabled={busy} data-testid="filed-save" onClick={save}>{t('Mark as done')}</Button></>}>
      <p className="text-sm">{t('Period {0} · amount {1} · due {2}', [item.period, money(item.amount), date(item.due)])}</p>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <Field label={t('Date you filed or paid')}><Input type="date" value={f.done_date} onChange={(e) => setF({ ...f, done_date: e.target.value })} /></Field>
        <Field label={t('Confirmation number (optional)')}><Input value={f.confirmation} onChange={(e) => setF({ ...f, confirmation: e.target.value })} /></Field>
      </div>
      {paysHere && item.amount > 0 && <>
        <label className="mt-3 flex items-center gap-2 text-sm"><input type="checkbox" checked={f.record} onChange={(e) => setF({ ...f, record: e.target.checked })} /> {t('Also record the payment in my books')}</label>
        {f.record && <Field className="mt-2" label={t('Paid from')}><Select value={f.account_id} onChange={(e) => setF({ ...f, account_id: e.target.value })}><option value="">{t('Choose…')}</option>{(banks || []).filter((a) => a.subtype === 'bank').map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</Select></Field>}
      </>}
    </Modal>
  );
}

function SettingsCard({ s, reload }) {
  const { user } = useAuth();
  const [f, setF] = useState(null);
  const [run, busy] = useAction();
  const v = f || { wh_frequency: s.wh_frequency, wh_account: s.wh_account, ui_account: s.ui_account, suta_rate: String(s.suta_rate) };
  const set = (k) => (e) => setF({ ...v, [k]: e.target.value });
  if (user.role !== 'owner') return null;
  return (
    <Card title={t('Utah accounts and rates')}>
      <div className="grid gap-3 md:grid-cols-4">
        <Field label={t('Utah withholding account (ends in WTH)')}><Input value={v.wh_account} onChange={set('wh_account')} placeholder="12345678901WTH" /></Field>
        <Field label={t('Utah unemployment (DWS) account')}><Input value={v.ui_account} onChange={set('ui_account')} /></Field>
        <Field label={t('Unemployment rate (%)')} hint={t('From your DWS rate notice')}><Input inputMode="decimal" value={v.suta_rate} onChange={set('suta_rate')} /></Field>
        <Field label={t('How you pay the withholding')}><Select value={v.wh_frequency} onChange={set('wh_frequency')}><option value="auto">{t('Automatic (monthly from $1,000 a month)')}</option><option value="quarterly">{t('Quarterly')}</option><option value="monthly">{t('Monthly')}</option></Select></Field>
      </div>
      <div className="mt-3"><Button disabled={busy || !f} onClick={async () => { const r = await run(() => api.put('/payroll/utah/settings', { ...v, suta_rate: Number(v.suta_rate) || 0 }), t('Saved')); if (r) { setF(null); reload(); } }}>{t('Save')}</Button></div>
    </Card>
  );
}

export function UtahTab() {
  const { can, user } = useAuth();
  const [year, setYear] = useState(Number(today().slice(0, 4)));
  const { data, loading, error, reload } = useLoad(() => api.get(`/payroll/utah?year=${year}`), [year]);
  const [mark, setMark] = useState(null);
  const [run, busy] = useAction();
  if (loading && !data) return <Loading />;
  if (!data) return <ErrorBox error={error} retry={reload} />;
  const w = data.withholding, h = data.newHires;
  const undo = async (it) => { if (!confirm(t('Undo “done”?'))) return; const r = await run(() => api.del(`/payroll/utah/filed/${it.kind}/${it.period}`), t('Undone')); if (r) reload(); };
  const status = (it) => it.done ? <Badge status="paid">{t('Done {0}', [date(it.done.done_date)])}</Badge> : it.due < today() ? <Badge status="overdue">{t('Late')}</Badge> : <Badge status="sent">{t('Open')}</Badge>;
  const action = (it) => !can('payroll', true) ? null : it.done ? <button className="text-xs text-slate-500 underline" onClick={() => undo(it)}>{t('Undo')}</button> : <button className="text-xs font-medium text-brand-700 underline" data-testid={`mark-${it.kind}-${it.period}`} onClick={() => setMark(it)}>{t('Mark as done')}</button>;
  const csv = (q) => run(() => downloadPost('/payroll/utah/dws-csv', { year, quarter: q, reviewed: true }, `utah-dws-wage-list-${year}-Q${q}.csv`), t('File downloaded'));
  return (
    <div className="space-y-4" data-testid="utah-tab">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="max-w-3xl text-sm text-slate-600">{t('Utah: Fluxo calculates the state tax with the official table ({0}) and shows what to file and pay. You file and pay at tap.utah.gov (withholding) and jobs.utah.gov (unemployment and new hires).', [data.table])}</p>
        <Select aria-label={t('Year')} value={year} onChange={(e) => setYear(Number(e.target.value))} className="w-28">{[0, 1, 2].map((d) => Number(today().slice(0, 4)) - d).map((y) => <option key={y}>{y}</option>)}</Select>
      </div>
      {!data.utahEmployer && <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800">{t('Your company state is not Utah. Set it in Payroll > Tax forms (employer details) if your business is in Utah.')}</p>}
      <SettingsCard s={data.settings} reload={reload} />
      <Card title={t('New hire report (within 20 days)')} pad={false}>
        {h.employerMissing.length > 0 && <p className="px-4 pt-3 text-sm text-rose-700">{t('Missing in the employer details: {0}', [h.employerMissing.map((m) => t(m)).join(', ')])}</p>}
        <Table head={[t('Employee'), t('Hire date'), t('Report by'), t('Address'), t('SSN'), t('Status'), '']} empty={t('No one hired in Utah in the last 12 months.')}>
          {h.rows.map((r) => (
            <tr key={r.id} data-testid={`newhire-${r.id}`}>
              <td className="td font-medium">{r.name}</td><td className="td">{date(r.hire_date)}</td><td className="td">{date(r.deadline)}</td>
              <td className="td">{r.address || <span className="text-rose-600">{t('Missing')}</span>}</td><td className="td">{r.ssn || <span className="text-rose-600">{t('Missing')}</span>}</td>
              <td className="td">{r.reported_at ? <Badge status="paid">{t('Reported {0}', [date(r.reported_at)])}</Badge> : r.late ? <Badge status="overdue">{t('Late')}</Badge> : <Badge status="sent">{t('To report')}</Badge>}</td>
              <td className="td text-right">{can('payroll', true) && <button className="text-xs font-medium text-brand-700 underline" onClick={async () => { const x = await run(() => api.post(`/payroll/utah/new-hires/${r.id}`, { date: today(), done: !r.reported_at })); if (x) reload(); }}>{r.reported_at ? t('Undo') : t('I reported it')}</button>}</td>
            </tr>
          ))}
        </Table>
        <p className="px-4 pb-3 text-xs text-slate-500">{t('Report at jobs.utah.gov/ui/employer → “Report New Hires”: employee name, address, SSN and hire date; your company name, address and EIN.')}</p>
      </Card>
      <Card title={t('Utah withholding ({0} payments)', [w.frequency === 'monthly' ? t('monthly') : t('quarterly')])} pad={false}>
        <Table head={[t('What'), t('Period'), t('Amount'), t('Due'), t('Status'), '']} empty={t('No Utah payroll this year.')}>
          {w.items.map((it) => (
            <tr key={it.kind + it.period}>
              <td className="td">{KIND()[it.kind]}{it.reconciliation && <div className="text-xs text-slate-500">{t('With the annual reconciliation and the W-2s')}</div>}{it.kind === 'ut_wh' && !it.payWithReturn && <div className="text-xs text-slate-500">{t('Return only: the payments are monthly')}</div>}</td>
              <td className="td">{it.period}</td><td className="td num">{money(it.amount)}</td><td className="td">{date(it.due)}</td><td className="td">{status(it)}</td><td className="td text-right">{action(it)}</td>
            </tr>
          ))}
        </Table>
        <p className="px-4 pb-3 text-xs text-slate-500">{t('File every period, even with no tax. On the W-2 (box 15) use your Utah withholding account number.')}</p>
      </Card>
      <Card title={t('Utah unemployment (wage base {0} per employee)', [money(data.uiBase)])} pad={false}>
        <Table head={[t('Quarter'), t('Employees'), t('Total wages'), t('Excess'), t('Taxable'), t('Contribution'), t('Due'), t('Status'), '']} empty={t('No Utah payroll this year.')}>
          {data.ui.map((q) => (
            <tr key={q.period}>
              <td className="td">{q.period}</td><td className="td num">{q.employees}</td><td className="td num">{money(q.totals.total)}</td><td className="td num">{money(q.totals.excess)}</td><td className="td num">{money(q.totals.taxable)}</td>
              <td className="td num">{money(q.totals.contribution)}{!q.rate && <div className="text-xs text-amber-700">{t('Rate missing')}</div>}</td><td className="td">{date(q.due)}</td>
              <td className="td">{status({ ...q, kind: 'ut_ui' })}</td>
              <td className="td text-right"><div className="flex flex-wrap justify-end gap-2">{user.role === 'owner' && q.employees > 0 && <button className="text-xs text-brand-700 underline" disabled={busy} onClick={() => confirm(t('Download the wage list with full SSNs? Check the amounts first.')) && csv(q.quarter)}>{t('Wage list (CSV)')}</button>}{action({ ...q, kind: 'ut_ui', amount: q.totals.contribution })}</div></td>
            </tr>
          ))}
        </Table>
        <p className="px-4 pb-3 text-xs text-slate-500">{t('File the quarterly report and the wage list at jobs.utah.gov. Check that the file matches the upload format DWS asks for.')}</p>
      </Card>
      {mark && <MarkDone item={mark} onClose={() => setMark(null)} onDone={() => { setMark(null); reload(); }} />}
    </div>
  );
}

const STATUS = () => ({ pending: t('Waiting'), approved: t('Approved'), denied: t('Denied'), cancelled: t('Cancelled') });
export function TimeOffTab() {
  const { can } = useAuth();
  const { data, loading, error, reload } = useLoad(() => api.get('/payroll/time-off'));
  const [run, busy] = useAction();
  if (loading && !data) return <Loading />;
  if (!data) return <ErrorBox error={error} retry={reload} />;
  const decide = async (r, decision) => {
    let res = await run(() => api.post(`/payroll/time-off/${r.id}`, { decision }), decision === 'approved' ? t('Approved') : t('Denied'));
    if (!res && decision === 'approved' && r.hours > r.pto_balance && confirm(t('{0} has only {1} hours. Approve anyway (the balance goes negative)?', [r.employee_name, r.pto_balance]))) res = await run(() => api.post(`/payroll/time-off/${r.id}`, { decision, allow_negative: true }), t('Approved'));
    if (res) reload();
  };
  return (
    <Card pad={false}>
      <Table head={[t('Employee'), t('Dates'), t('Hours'), t('Balance'), t('Note'), t('Status'), '']} empty={t('No time off requests yet. Employees ask from their portal link.')}>
        {data.map((r) => (
          <tr key={r.id} data-testid={`pto-${r.id}`}>
            <td className="td font-medium">{r.employee_name}</td><td className="td">{date(r.start_date)} – {date(r.end_date)}</td><td className="td num">{r.hours}</td><td className="td num">{r.pto_balance}</td>
            <td className="td">{r.note}</td><td className="td">{STATUS()[r.status]}</td>
            <td className="td text-right">{r.status === 'pending' && can('payroll', true) && <div className="flex justify-end gap-2"><button disabled={busy} className="text-xs font-medium text-emerald-700 underline" onClick={() => decide(r, 'approved')}>{t('Approve')}</button><button disabled={busy} className="text-xs text-rose-700 underline" onClick={() => decide(r, 'denied')}>{t('Deny')}</button></div>}</td>
          </tr>
        ))}
      </Table>
    </Card>
  );
}

export const fullDefaults = (emp) => ({ work_state: emp?.work_state || '', w4_multiple_jobs: !!emp?.w4_multiple_jobs, w4_head_of_household: !!emp?.w4_head_of_household, w4_other_income: fromCents(emp?.w4_other_income || 0),
  w4_deductions: fromCents(emp?.w4_deductions || 0), birth_date: emp?.birth_date || '', i9_done_at: emp?.i9_done_at || '', pto_accrual: String(emp?.pto_accrual ?? 0), pto_balance: String(emp?.pto_balance ?? 0) });
