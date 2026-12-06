import { useState } from 'react';
import { useParams } from 'react-router-dom';
import { t, lang, LANGS, setLang } from '../i18n.jsx';
import { api } from '../api.js';
import { date, money } from '../format.js';
import { Button, ErrorBox, Field, Input, Loading, Select, useAction, useLoad } from '../components/ui.jsx';

// Portal do funcionário (link pessoal enviado pela empresa): holerites, W-4, endereço e férias. Não tem senha:
// quem tem o link entra, por isso a empresa pode trocar ou cancelar o link a qualquer hora.

const TAX = () => ({ fit: t('Federal income tax'), ss_ee: t('Social Security'), med_ee: t('Medicare'), addmed_ee: t('Additional Medicare'), sit: t('State income tax') });
const EARN = () => ({ Regular: t('Regular pay'), Overtime: t('Overtime'), Bonus: t('Bonus'), 'Other earnings': t('Other earnings') });

function Stub({ token, runId, onClose }) {
  const { data, loading, error } = useLoad(() => api.get(`/public/employee/${token}/stub/${runId}`), [runId]);
  if (loading) return <Loading />;
  if (!data) return <ErrorBox error={error} />;
  const taxes = TAX(), earn = EARN();
  const row = (l, v, b = false) => <div className={`flex justify-between gap-3 py-1 ${b ? 'font-semibold' : ''}`}><span className="min-w-0">{l}</span><span className="num shrink-0">{v}</span></div>;
  return (
    <div className="card p-5" data-testid="stub">
      <div className="no-print mb-3 flex flex-wrap justify-between gap-2"><Button variant="ghost" onClick={onClose}>← {t('Back')}</Button><Button onClick={() => window.print()}>{t('Print / save as PDF')}</Button></div>
      <div className="border-b border-slate-100 pb-3"><div className="text-lg font-semibold">{data.company}</div><div className="text-sm text-slate-500">{t('Pay stub')} · {data.employee}</div>
        <div className="text-sm text-slate-500">{t('Pay date {0} · period {1} – {2}', [date(data.pay_date), date(data.period_start), date(data.period_end)])}</div></div>
      <div className="mt-3 text-sm">
        <div className="text-xs font-semibold uppercase text-slate-500">{t('Earnings')}</div>
        {data.earnings.map((e) => row(`${earn[e.label] || e.label}${e.hours ? ` (${e.hours} h)` : ''}`, money(e.amount)))}
        {row(t('Gross pay'), money(data.gross), true)}
        <div className="mt-3 text-xs font-semibold uppercase text-slate-500">{t('Taxes')} <span className="font-normal normal-case">({t('this pay')} · {t('year to date')})</span></div>
        {data.taxes.map((x) => row(taxes[x.code], `${money(x.amount)} · ${money(x.ytd)}`))}
        {data.pretax > 0 && row(t('Pre-tax deduction'), money(data.pretax))}
        {data.deduction > 0 && row(data.deduction_label || t('After-tax deduction'), money(data.deduction))}
        <div className="mt-2 border-t border-slate-100 pt-2">{row(t('Net pay'), money(data.net), true)}</div>
        <div className="mt-3 text-xs text-slate-500">{t('Year to date: gross {0}, net {1}', [money(data.ytd.gross), money(data.ytd.net)])}{data.pto_accrued ? ` · ${t('Time off earned: {0} h', [data.pto_accrued])}` : ''}</div>
      </div>
    </div>
  );
}

function W4({ token, w4, onSaved }) {
  const [f, setF] = useState({ status: w4.status, multiple_jobs: w4.multiple_jobs, credits: String(w4.credits / 100), other_income: String(w4.other_income / 100), deductions: String(w4.deductions / 100), extra_withholding: String(w4.extra_withholding / 100), signature: '', certify: false });
  const [run, busy] = useAction();
  const set = (k) => (e) => setF({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  return (
    <form className="card space-y-3 p-5" onSubmit={async (e) => { e.preventDefault(); const r = await run(() => api.post(`/public/employee/${token}/w4`, f), t('W-4 signed. It applies to your next paychecks.')); if (r) onSaved(); }}>
      <h2 className="font-semibold">{t('Form W-4 (federal withholding)')}</h2>
      {w4.signed_at && <p className="text-xs text-slate-500">{t('Last signed on {0} by {1}', [date(String(w4.signed_at).slice(0, 10)), w4.signed_name])}</p>}
      <Field label={t('Step 1(c): filing status')}><Select value={f.status} onChange={set('status')}><option value="single">{t('Single or married filing separately')}</option><option value="married">{t('Married filing jointly')}</option><option value="head">{t('Head of household')}</option></Select></Field>
      <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1" checked={f.multiple_jobs} onChange={set('multiple_jobs')} /> <span>{t('Step 2(c): I have two jobs in total, or I am married filing jointly and my spouse also works')}</span></label>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t('Step 3: dependents credit per year ($)')}><Input inputMode="decimal" value={f.credits} onChange={set('credits')} /></Field>
        <Field label={t('Step 4(a): other income per year ($)')}><Input inputMode="decimal" value={f.other_income} onChange={set('other_income')} /></Field>
        <Field label={t('Step 4(b): deductions per year ($)')}><Input inputMode="decimal" value={f.deductions} onChange={set('deductions')} /></Field>
        <Field label={t('Step 4(c): extra withholding per paycheck ($)')}><Input inputMode="decimal" value={f.extra_withholding} onChange={set('extra_withholding')} /></Field>
      </div>
      <p className="text-xs text-slate-500">{t('Use the official IRS Form W-4 instructions and worksheets to find these numbers. Utah uses the same filing status.')}</p>
      <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1" checked={f.certify} onChange={set('certify')} /> <span>{t('Under penalties of perjury, I declare that this certificate, to the best of my knowledge and belief, is true, correct, and complete.')}</span></label>
      <Field label={t('Type your full name to sign')}><Input value={f.signature} onChange={set('signature')} autoComplete="name" /></Field>
      <Button disabled={busy} data-testid="w4-sign">{busy ? t('Working…') : t('Sign W-4')}</Button>
    </form>
  );
}

function Contact({ token, emp, onSaved }) {
  const [f, setF] = useState({ address: emp.address || '', city: emp.city || '', state: emp.state || '', zip: emp.zip || '', birth_date: emp.birth_date || '' });
  const [run, busy] = useAction();
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  return (
    <form className="card space-y-3 p-5" onSubmit={async (e) => { e.preventDefault(); const r = await run(() => api.post(`/public/employee/${token}/contact`, f), t('Saved')); if (r) onSaved(); }}>
      <h2 className="font-semibold">{t('My address')}</h2>
      <p className="text-xs text-slate-500">{t('It goes on your W-2. Keep it up to date.')}</p>
      <Field label={t('Street address')}><Input value={f.address} onChange={set('address')} autoComplete="street-address" /></Field>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label={t('City')}><Input value={f.city} onChange={set('city')} /></Field>
        <Field label={t('State (2 letters)')}><Input maxLength={2} value={f.state} onChange={set('state')} /></Field>
        <Field label={t('ZIP code')}><Input inputMode="numeric" value={f.zip} onChange={set('zip')} /></Field>
      </div>
      <Field label={t('Date of birth (optional)')}><Input type="date" value={f.birth_date} onChange={set('birth_date')} /></Field>
      <Button disabled={busy}>{t('Save')}</Button>
    </form>
  );
}

const STATUS = () => ({ pending: t('Waiting'), approved: t('Approved'), denied: t('Denied'), cancelled: t('Cancelled') });
function TimeOff({ token, pto, onSaved }) {
  const [f, setF] = useState({ start_date: '', end_date: '', hours: '8', note: '' });
  const [run, busy] = useAction();
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  return (
    <div className="card space-y-3 p-5">
      <h2 className="font-semibold">{t('Time off')}</h2>
      <p className="text-sm">{t('Balance: {0} hours', [pto.balance])}{pto.accrual ? ` · ${t('You earn {0} hours each paycheck', [pto.accrual])}` : ''}</p>
      <form className="grid gap-3 sm:grid-cols-4" onSubmit={async (e) => { e.preventDefault(); const r = await run(() => api.post(`/public/employee/${token}/time-off`, f), t('Request sent')); if (r) { setF({ start_date: '', end_date: '', hours: '8', note: '' }); onSaved(); } }}>
        <Field label={t('First day')}><Input type="date" required value={f.start_date} onChange={set('start_date')} /></Field>
        <Field label={t('Last day')}><Input type="date" required value={f.end_date} onChange={set('end_date')} /></Field>
        <Field label={t('Hours')}><Input inputMode="decimal" required value={f.hours} onChange={set('hours')} /></Field>
        <Field label={t('Note (optional)')}><Input value={f.note} onChange={set('note')} /></Field>
        <div className="sm:col-span-4"><Button disabled={busy} data-testid="pto-send">{t('Ask for time off')}</Button></div>
      </form>
      {pto.requests.length > 0 && <ul className="divide-y divide-slate-100 text-sm">{pto.requests.map((r) => (
        <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2"><span>{date(r.start_date)} – {date(r.end_date)} · {r.hours} h{r.note ? ` · ${r.note}` : ''}</span>
          <span className="flex items-center gap-2"><span className="text-slate-500">{STATUS()[r.status]}</span>{r.status === 'pending' && <button className="text-xs text-rose-700 underline" onClick={async () => { const x = await run(() => api.del(`/public/employee/${token}/time-off/${r.id}`), t('Cancelled')); if (x) onSaved(); }}>{t('Cancel')}</button>}</span></li>))}</ul>}
    </div>
  );
}

export default function EmployeePortal() {
  const { token } = useParams();
  const [tab, setTab] = useState('stubs');
  const [stub, setStub] = useState(null);
  const { data, loading, error, reload } = useLoad(() => api.get(`/public/employee/${token}`), [token]);
  if (loading && !data) return <Loading />;
  if (!data) return <div className="mx-auto mt-20 max-w-md p-4"><ErrorBox error={error} /></div>;
  const tabs = [['stubs', t('Pay stubs')], ['w4', t('W-4')], ['pto', t('Time off')], ['me', t('My address')]];
  return (
    <div className="mx-auto max-w-3xl space-y-4 p-4 md:p-8" data-testid="employee-portal">
      <div className="no-print flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0"><div className="text-xs uppercase tracking-wider text-slate-500">{data.company}</div><h1 className="text-xl font-semibold">{data.employee.name}</h1><div className="text-sm text-slate-500">{data.employee.position}</div></div>
        <Select aria-label={t('Language')} value={lang} onChange={(e) => setLang(e.target.value)} className="w-32">{Object.entries(LANGS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Select>
      </div>
      {stub ? <Stub token={token} runId={stub} onClose={() => setStub(null)} /> : <>
        <div className="no-print grid grid-cols-2 gap-2 sm:grid-cols-4" role="tablist">{tabs.map(([k, l]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => setTab(k)} className={`rounded-lg border px-3 py-2 text-sm ${tab === k ? 'border-brand-600 bg-brand-50 font-medium text-brand-700' : 'border-slate-200 bg-white text-slate-600'}`}>{l}</button>))}</div>
        {tab === 'stubs' && <div className="card p-5">
          <p className="text-sm text-slate-600">{t('This year: gross {0} · taxes {1} · net {2}', [money(data.ytd.gross), money(data.ytd.taxes), money(data.ytd.net)])}</p>
          {data.stubs.length ? <ul className="mt-3 divide-y divide-slate-100">{data.stubs.map((s) => (
            <li key={s.run_id}><button type="button" className="flex w-full flex-wrap items-center justify-between gap-2 py-3 text-left text-sm hover:bg-slate-50" onClick={() => setStub(s.run_id)}>
              <span>{date(s.pay_date)} <span className="text-slate-500">· {date(s.period_start)} – {date(s.period_end)}</span></span><span className="font-medium">{money(s.net)} →</span></button></li>))}</ul>
            : <p className="mt-3 text-sm text-slate-500">{t('No pay stubs yet.')}</p>}
        </div>}
        {tab === 'w4' && <W4 token={token} w4={data.w4} onSaved={reload} />}
        {tab === 'pto' && <TimeOff token={token} pto={data.pto} onSaved={reload} />}
        {tab === 'me' && <Contact token={token} emp={data.employee} onSaved={reload} />}
      </>}
      <p className="no-print text-center text-xs text-slate-400">{t('Your personal link. Do not share it. Questions about your pay: talk to {0}.', [data.company])}</p>
    </div>
  );
}
