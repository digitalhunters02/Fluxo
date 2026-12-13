import { useState } from 'react';
import { t } from '../i18n.jsx';
import { api, setToken } from '../api.js';
import { Button, Field, Input, Modal, useAction, useLoad } from './ui.jsx';

// Trocar de empresa sem sair (igual ao Rex). Cada empresa continua com os seus livros, banco e usuários;
// o que liga as empresas é o login da mesma pessoa (provado pela senha).
export function useCompanies() {
  const { data, reload } = useLoad(() => api.get('/me/companies').catch(() => ({ enabled: false, companies: [] })), []);
  return { enabled: !!data?.enabled, current: data?.current || '', companies: data?.companies || [], reload };
}

/** Troca para outra empresa ligada e recarrega o app nela (opcionalmente já numa tela). */
export async function switchCompany(slug, path = '/') {
  const r = await api.post('/me/switch', { slug });
  setToken(r.token);
  window.location.assign(path);
}

function AddCompany({ onClose, onDone }) {
  const [mode, setMode] = useState('new');
  const [f, setF] = useState({ company_name: '', password: '', email: '', code: '' });
  const [created, setCreated] = useState(null);
  const [run, busy] = useAction();
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const submit = async (e) => {
    e.preventDefault();
    if (mode === 'new') {
      const r = await run(() => api.post('/me/companies/new', { company_name: f.company_name, password: f.password }));
      if (r) { setCreated(r); onDone(); }
    } else {
      const r = await run(() => api.post('/me/companies/link', { email: f.email, password: f.password, code: f.code || undefined }), t('Company added to your list'));
      if (r) { onDone(); onClose(); }
    }
  };
  if (created) {
    return (
      <Modal title={t('Company created')} onClose={onClose} footer={<><Button variant="ghost" onClick={onClose}>{t('Stay here')}</Button><Button data-testid="open-new-company" onClick={() => run(() => switchCompany(created.slug))}>{t('Open {0}', [created.name])}</Button></>}>
        <p className="text-sm">{t('{0} is ready, with its own books, bank and users. It is already in your list: switch from the menu, no need to sign out.', [created.name])}</p>
        <p className="mt-3 rounded-lg bg-slate-50 p-3 text-sm">{t('Login of the new company: {0} (same password). Emails for it arrive in your inbox.', [created.email])}</p>
      </Modal>
    );
  }
  return (
    <Modal title={t('Add company')} onClose={onClose}>
      <div className="mb-4 grid grid-cols-2 gap-2" role="tablist">
        {[['new', t('Create a new company')], ['link', t('Link one I already have')]].map(([k, l]) => (
          <button key={k} type="button" role="tab" aria-selected={mode === k} onClick={() => setMode(k)} className={`rounded-lg border px-3 py-2 text-sm ${mode === k ? 'border-brand-600 bg-brand-50 font-medium text-brand-700' : 'border-slate-200 text-slate-600'}`}>{l}</button>
        ))}
      </div>
      <form onSubmit={submit} className="space-y-3">
        {mode === 'new' ? <>
          <p className="text-sm text-slate-600">{t('The new company starts empty, with its own books. You will be its owner.')}</p>
          <Field label={t('Company name')}><Input required value={f.company_name} onChange={set('company_name')} placeholder={t('My Company LLC')} /></Field>
          <Field label={t('Your current password')} hint={t('To confirm it is you.')}><Input required type="password" autoComplete="current-password" value={f.password} onChange={set('password')} /></Field>
        </> : <>
          <p className="text-sm text-slate-600">{t('Sign in once with the login of the other company. After that, you switch from the menu.')}</p>
          <Field label={t('Email of the other company')}><Input required type="email" autoComplete="off" value={f.email} onChange={set('email')} /></Field>
          <Field label={t('Password of the other company')}><Input required type="password" autoComplete="off" value={f.password} onChange={set('password')} /></Field>
          <Field label={t('Two-step code (if that login uses it)')}><Input inputMode="numeric" autoComplete="one-time-code" value={f.code} onChange={set('code')} /></Field>
        </>}
        <div className="flex justify-end gap-2 pt-1"><Button type="button" variant="ghost" onClick={onClose}>{t('Cancel')}</Button><Button data-testid="add-company-submit" disabled={busy}>{busy ? t('Working…') : mode === 'new' ? t('Create company') : t('Add to my list')}</Button></div>
      </form>
    </Modal>
  );
}

/** Nome da empresa no topo do menu; com várias empresas, vira o seletor. */
export default function CompanySwitcher({ name, role }) {
  const c = useCompanies();
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState('');
  const [run, busy] = useAction();
  if (!c.enabled) return <div className="truncate text-xs text-indigo-200">{name}</div>;
  const others = c.companies.filter((x) => x.slug !== c.current);
  return (
    <div>
      <button type="button" data-testid="company-switcher" onClick={() => setOpen(!open)} aria-expanded={open} aria-haspopup="menu"
        className="flex max-w-full items-center gap-1 truncate rounded text-left text-xs text-indigo-200 hover:text-white">
        <span className="truncate">{name}</span><span aria-hidden="true">▾</span>
      </button>
      {open && <>
        <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} aria-hidden="true" />
        <div role="menu" className="absolute inset-x-0 top-full z-50 mt-1 rounded-xl bg-white p-2 text-sm text-slate-800 shadow-2xl">
          <div className="px-2 pb-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400">{t('Your companies')}</div>
          <div className="flex items-center gap-2 rounded-lg bg-brand-50 px-2 py-2 font-medium text-brand-700"><span aria-hidden="true">✓</span><span className="min-w-0 flex-1 truncate">{name}</span></div>
          {others.map((x) => (
            <div key={x.slug} className="flex items-center gap-1">
              <button type="button" role="menuitem" disabled={busy || x.suspended} onClick={() => run(() => switchCompany(x.slug))} className="min-w-0 flex-1 truncate rounded-lg px-2 py-2 text-left hover:bg-slate-100 disabled:opacity-50">
                <span className="ml-5">{x.name}</span>{x.suspended && <span className="ml-1 text-xs text-rose-600">({t('suspended')})</span>}
              </button>
              {removing === x.slug
                ? <button type="button" className="shrink-0 rounded px-2 py-1 text-xs font-medium text-rose-600 hover:bg-rose-50" onClick={async () => { const ok = await run(() => api.del(`/me/companies/${x.slug}`), t('Removed from your list')); setRemoving(''); if (ok) c.reload(); }}>{t('Remove?')}</button>
                : <button type="button" aria-label={t('Remove {0} from my list', [x.name])} title={t('Remove from my list (the company is not deleted)')} className="shrink-0 rounded px-2 py-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700" onClick={() => setRemoving(x.slug)}>✕</button>}
            </div>
          ))}
          {role !== 'cpa' && <button type="button" role="menuitem" data-testid="add-company" onClick={() => { setOpen(false); setAdding(true); }} className="mt-1 w-full rounded-lg border-t border-slate-100 px-2 py-2 text-left text-brand-700 hover:bg-slate-100">+ {t('Add company')}</button>}
        </div>
      </>}
      {adding && <AddCompany onClose={() => setAdding(false)} onDone={c.reload} />}
    </div>
  );
}
