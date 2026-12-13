import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { t } from '../i18n.jsx';
import { api, qs, downloadFile } from '../api.js';
import { date, money, today } from '../format.js';
import { Button, Card, ErrorBox, Loading, Modal, PageHeader, useAction, useLoad } from '../components/ui.jsx';
import { useAuth } from '../App.jsx';
import PlanBadge, { usePlan } from '../PlanBadge.jsx';

// Assistente com lista de tarefas por área. Marcar o quadradinho faz a tarefa: o Fluxo executa na hora ('run'),
// mostra antes o que vai mudar e espera o "confirmar" ('confirm'), abre a tela certa ('link') ou só registra que você fez ('tick').
const AREAS = () => ({ sales: t('Sales'), purchases: t('Purchases'), banking: t('Banking'), payroll: t('Payroll'), taxes: t('Taxes'), close: t('Month close'), year: t('Year end') });
const AREA_MODULE = { sales: 'sales', purchases: 'purchases', banking: 'banking', payroll: 'payroll', taxes: 'accounting', close: 'accounting', year: 'accounting' };
export const TITLE = () => ({
  recurring: t('Create this month’s recurring invoices'),
  drafts: t('Issue the draft invoices'),
  overdue: t('Follow up on overdue invoices (AI writes the message)'),
  ar_review: t('Review who owes you'),
  approvals: t('Approve the bills waiting for approval'),
  bills_due: t('Pay the bills due in the next 7 days'),
  receipts: t('Attach receipts to this month’s expenses'),
  bank_ai: t('Let the AI suggest categories for bank transactions'),
  bank_accept: t('Record the suggested bank transactions'),
  bank_rest: t('Categorize the remaining bank transactions'),
  reconcile: t('Reconcile the bank and card statements'),
  pay_runs: t('Run payroll for the period'),
  payroll_taxes: t('Pay payroll taxes (EFTPS and the state)'),
  sales_tax: t('File and pay sales tax'),
  estimated_tax: t('Pay quarterly estimated taxes (IRS and Utah)'),
  depreciation: t('Post depreciation'),
  summary: t('Month summary in plain words (AI)'),
  close_month: t('Close the month (lock the books)'),
  accountant_pack: t('Download the accountant package for the year'),
  tax_forms: t('Send W-2 and 1099 forms (by January 31)'),
  send_accountant: t('Send the package to your accountant'),
  new_hire: t('Report new hires to Utah (within 20 days)'),
  time_off: t('Answer the time off requests'),
  ut_withholding: t('File and pay Utah withholding'),
  ut_ui: t('File the Utah unemployment report (DWS)'),
});
const MONEY_DETAIL = ['payroll_taxes', 'sales_tax', 'estimated_tax', 'ut_withholding', 'ut_ui'];
const KIND_HINT = () => ({ run: t('Check to do it now'), confirm: t('Check to see what will change, then confirm'), link: t('Opens the screen'), tick: t('Check when you have done it'), download: t('Check to download') });

export function detailText(it) {
  if (it.status === 'na') return t('Not needed');
  if (it.detail === null || it.detail === undefined) return '';
  if (it.key === 'estimated_tax') return t('Profit this year: {0}. Set aside about {1} for taxes.', [money(it.detail), money(it.extra?.setAside || 0)]);
  if (MONEY_DETAIL.includes(it.key)) return it.detail > 0 ? t('Owed: {0}', [money(it.detail)]) : '';
  if (it.key === 'close_month') return it.status === 'done' ? '' : t('{0} close items still open', [it.detail]);
  return it.status === 'done' || !it.detail ? '' : t('{0} to do', [it.detail]);
}

/** Resultado da última vez que a tarefa rodou (mensagem traduzida + detalhes). */
function Result({ it }) {
  const l = it.last;
  if (!l) return null;
  const drafts = l.data?.drafts || [];
  return (
    <div className="mt-2 rounded-lg bg-slate-50 p-2.5 text-xs text-slate-600" data-testid={`result-${it.key}`}>
      <p className="whitespace-pre-wrap break-words">{l.message === '{0}' ? (l.vars[0] || '') : t(l.message, l.vars)}</p>
      {drafts.length > 0 && <ul className="mt-2 space-y-2">{drafts.map((d) => (
        <li key={d.id} className="rounded border border-slate-200 bg-white p-2">
          <Link className="font-medium text-brand-700 underline" to={`/document/${d.id}`}>{d.number}</Link> · {d.contact} · {money(d.balance)}
          {d.body && <details className="mt-1"><summary className="cursor-pointer">{t('See the message')}</summary><p className="mt-1 font-medium">{d.subject}</p><p className="whitespace-pre-wrap">{d.body}</p></details>}
        </li>))}</ul>}
      <p className="mt-1 text-[11px] text-slate-400">{date(String(l.at).slice(0, 10))}{l.by ? ` · ${l.by}` : ''}</p>
    </div>
  );
}

function PreviewModal({ it, preview, onClose, onConfirm, busy }) {
  const p = preview;
  const rows = p.data?.docs || p.data?.txns || [];
  const blocked = it.key === 'close_month' && p.data && !p.data.ready;
  return (
    <Modal title={TITLE()[it.key]} onClose={onClose} footer={<><Button variant="ghost" onClick={onClose}>{t('Cancel')}</Button>{!blocked && <Button data-testid="assistant-confirm" disabled={busy} onClick={onConfirm}>{busy ? t('Working…') : t('Confirm')}</Button>}</>}>
      <p className="text-sm">{t(p.message, p.vars)}</p>
      {rows.length > 0 && <ul className="mt-3 max-h-64 space-y-1 overflow-y-auto text-sm">{rows.map((r, i) => (
        <li key={i} className="flex justify-between gap-3 border-b border-slate-100 py-1"><span className="min-w-0 break-words">{r.number || `${date(r.date)} · ${r.description}`}{r.account ? ` → ${r.account}` : ''}</span><span className="shrink-0 tabular-nums">{money(r.total ?? r.amount)}</span></li>))}</ul>}
      {blocked && <p className="mt-3 text-sm"><Link className="text-brand-700 underline" to="/close">{t('Open the month close')}</Link></p>}
    </Modal>
  );
}

/** Lista de uma área (ou de todas). `compact` = bloco recolhível para o topo das telas de cada setor. */
export function AssistantChecklist({ area = null, compact = false, period: fixedPeriod }) {
  const period = fixedPeriod || today().slice(0, 7);
  const { can } = useAuth();
  const plan = usePlan();
  const nav = useNavigate();
  const [open, setOpen] = useState(!compact);
  const [preview, setPreview] = useState(null); // { it, preview }
  const [run, busy] = useAction();
  const [working, setWorking] = useState('');
  const { data, loading, error, reload } = useLoad(() => api.get(`/assistant${qs({ period, area })}`), [period, area]);
  if (!data && loading) return compact ? null : <Loading />;
  if (!data) return compact ? null : <ErrorBox error={error} retry={reload} />;
  const names = AREAS(), titles = TITLE(), hints = KIND_HINT();
  const refresh = () => reload();
  const doRun = async (it, confirm = false) => {
    setWorking(it.key);
    const r = await run(() => api.post('/assistant/run', { period, key: it.key, confirm }));
    setWorking('');
    if (!r) return;
    if (r.needsConfirm) { setPreview({ it, preview: r.preview }); return; }
    setPreview(null); refresh(r.checklist);
  };
  const click = async (it) => {
    if (it.status === 'locked') { plan.openGate(it.feature || it.addon); return; }
    if (it.status === 'na' || working) return;
    const kind = it.action.kind;
    if (kind === 'link') { nav(it.action.link); return; }
    if (kind === 'tick') { const c = await run(() => api.post('/assistant/tick', { period, key: it.key, done: it.status !== 'done' })); if (c) refresh(c); return; }
    if (kind === 'download') {
      const y = period.slice(0, 4);
      const ok = await run(async () => { await downloadFile(`/accountant/pack.zip${qs({ from: `${y}-01-01`, to: `${y}-12-31` })}`, `accountant-${y}.zip`); return true; }, t('Accountant package downloaded'));
      if (ok) { const r = await api.post('/assistant/run', { period, key: it.key }).catch(() => null); refresh(r?.checklist); }
      return;
    }
    if (it.status === 'done' && kind === 'confirm') return;
    doRun(it);
  };
  const items = data.items;
  const groups = Object.keys(names).filter((a) => items.some((i) => i.area === a));
  const header = <span>{t('Checklist')} <span className="text-slate-500">· {t('{0} of {1} done', [data.done, data.total])}</span></span>;
  const list = groups.map((a) => (
    <div key={a} className={area ? '' : 'mb-5'}>
      {!area && <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-500">{names[a]}</h3>}
      <ul className="space-y-2">{items.filter((i) => i.area === a).map((it) => {
        const w = can(AREA_MODULE[it.area], true);
        const done = it.status === 'done' || it.status === 'na';
        const extra = detailText(it);
        return (
          <li key={it.key} data-testid={`task-${it.key}`} className="rounded-xl border border-slate-200 bg-white p-3">
            <div className="flex items-start gap-3">
              <input type="checkbox" aria-label={titles[it.key]} className="mt-0.5 h-5 w-5 shrink-0 cursor-pointer accent-brand-600" checked={done} disabled={!w || it.status === 'na' || working === it.key}
                onChange={() => click(it)} />
              <div className="min-w-0 flex-1">
                <button type="button" className={`text-left text-sm font-medium ${done ? 'text-slate-400 line-through' : 'text-slate-800'}`} onClick={() => w && click(it)} disabled={!w}>
                  {titles[it.key]} {it.status === 'locked' && <PlanBadge gate={it.feature || it.addon} />}
                </button>
                <p className="text-xs text-slate-500">{working === it.key ? t('Working…') : [extra, !done && it.status !== 'locked' ? hints[it.action.kind] : ''].filter(Boolean).join(' · ')}
                  {it.action.link && it.action.kind === 'tick' && <> · <Link className="text-brand-700 underline" to={it.action.link}>{t('Open it')}</Link></>}</p>
                {it.error && <p className="text-xs text-rose-600">{t(it.error)}</p>}
                <Result it={it} />
              </div>
            </div>
          </li>
        );
      })}</ul>
    </div>
  ));
  const modal = preview && <PreviewModal it={preview.it} preview={preview.preview} busy={busy} onClose={() => setPreview(null)} onConfirm={() => doRun(preview.it, true)} />;
  if (compact) {
    return (
      <div className="no-print mb-4 rounded-xl border border-brand-100 bg-brand-50/60 p-3" data-testid={`checklist-${area}`}>
        <button type="button" className="flex w-full items-center justify-between gap-3 text-left text-sm font-medium" onClick={() => setOpen(!open)} aria-expanded={open}>
          {header}<span aria-hidden="true">{open ? '▾' : '▸'}</span>
        </button>
        {open && <div className="mt-3">{list}</div>}
        {modal}
      </div>
    );
  }
  return <>{list}{modal}</>;
}

export default function Assistant() {
  const [period, setPeriod] = useState(today().slice(0, 7));
  return (
    <>
      <PageHeader title={t('Assistant')} subtitle={t('Your checklist for the month. Check a box and Fluxo does the task: it shows what will change before anything that touches your books, and it never sends or pays anything on its own.')}>
        <input type="month" className="field" aria-label={t('Month')} value={period} max={today().slice(0, 7)} onChange={(e) => e.target.value && setPeriod(e.target.value)} />
      </PageHeader>
      <Card><AssistantChecklist period={period} key={period} /></Card>
    </>
  );
}
