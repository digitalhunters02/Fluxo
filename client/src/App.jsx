import { t, tr, lang, LANGS, setLang } from './i18n.jsx';
import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { Link, NavLink, Navigate, Route, Routes, useNavigate, useLocation } from 'react-router-dom';
import { getTheme, isDark, setTheme } from './theme.js';
import { api, getToken, setToken, setUnauthorizedHandler, setReauthHandler, forceRefresh } from './api.js';
import { setFormat } from './format.js';
import { ToastProvider, Loading, Button, Field, Input, Select, useAction } from './components/ui.jsx';
import Dashboard from './pages/Dashboard.jsx';
import Docs from './pages/Docs.jsx';
import DocEditor from './pages/DocEditor.jsx';
import DocView from './pages/DocView.jsx';
import Expenses from './pages/Expenses.jsx';
import Contacts from './pages/Contacts.jsx';
import Items from './pages/Items.jsx';
import Banking from './pages/Banking.jsx';
import Accounting from './pages/Accounting.jsx';
import Projects from './pages/Projects.jsx';
import Recurring from './pages/Recurring.jsx';
import Reports from './pages/Reports.jsx';
import Settings from './pages/Settings.jsx';
import Payroll from './pages/Payroll.jsx';
import Admin from './pages/Admin.jsx';
import Assets from './pages/Assets.jsx';
import Close from './pages/Close.jsx';
import { Forgot, Reset, ConfirmEmail } from './pages/Recover.jsx';
import GlobalSearch from './components/GlobalSearch.jsx';
import Reminders, { useReminderCount } from './pages/Reminders.jsx';
import Assistant from './pages/Assistant.jsx';
import CompanySwitcher from './components/CompanySwitcher.jsx';
import AskFluxo from './components/AskFluxo.jsx';
import PublicDoc from './pages/PublicDoc.jsx';
import EmployeePortal from './pages/EmployeePortal.jsx';
import { AccountantInvitePage } from './pages/Accountants.jsx';
import { Gate } from './components/plan.jsx';
import PlanBadge, { usePlanGate } from './PlanBadge.jsx';
import PlanPreview, { PlanPreviewBar, PlanPreviewFrame } from './PlanPreview.jsx';
import { AppPlanProvider, usePlanTheme } from './components/planBridge.jsx';
import { NAV_GATES } from './planConfig.js';
import Connections from './pages/Connections.jsx';
import { Pricing, Welcome } from './pages/Pricing.jsx';
import { ReauthModal, ForceSetup } from './pages/SecurityUI.jsx';
import Legal, { LegalLinks } from './pages/Legal.jsx';
import { SupportLine, SupportNavLink } from './components/Support.jsx';
import InstallApp from './components/InstallApp.jsx';

const AuthCtx = createContext(null);
export const useAuth = () => useContext(AuthCtx);

function ThemeToggle({ className = '' }) {
  const [theme, setThemeState] = useState(getTheme());
  const dark = isDark(theme);
  const toggle = () => { const next = dark ? 'light' : 'dark'; setTheme(next); setThemeState(next); };
  return (
    <button type="button" onClick={toggle} aria-label={dark ? t('Switch to light mode') : t('Switch to dark mode')} title={dark ? t('Light mode') : t('Dark mode')}
      className={`inline-flex h-10 w-10 items-center justify-center rounded-lg text-lg hover:bg-white/10 ${className}`}>{dark ? '☀' : '☾'}</button>
  );
}

function LangSwitch({ dark = false }) {
  return (
    <select aria-label="Language" value={lang} onChange={(e) => setLang(e.target.value)}
      className={`rounded-md border px-2 py-1 text-xs ${dark ? 'border-white/20 bg-white/10 text-white' : 'border-slate-300 bg-white text-slate-700'}`}>
      {Object.entries(LANGS).map(([k, l]) => <option key={k} value={k} className="text-slate-900">{l}</option>)}
    </select>
  );
}

function AuthScreen({ status, onAuth, ssoError }) {
  const [run, busy] = useAction();
  const [f, setF] = useState({ company_name: '', name: '', email: '', password: '', demo: true, currency: 'USD', plan: 'advanced', code: '', remember: true });
  const [need2fa, setNeed2fa] = useState(false); // a conta tem verificação em dois passos: pede o código depois da senha
  const set = (k) => (e) => setF({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  if (status.needsSetup && status.requirePayment) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-gradient-to-br from-brand-900 via-brand-700 to-brand-500 p-4">
        <div className="w-full max-w-md rounded-2xl bg-white p-7 text-center shadow-2xl">
          <div className="mx-auto mb-4 flex h-10 w-10 items-center justify-center rounded-xl bg-brand-600 text-lg font-bold text-white">F</div>
          <h1 className="text-lg font-semibold">{t('Choose a plan to get started')}</h1>
          <p className="mt-2 text-sm text-slate-500">{t('Your workspace is created right after you pick a plan and pay.')}</p>
          <a href="/pricing" className="btn btn-primary mt-5 w-full">{t('See plans and pricing')}</a>
          <div className="mt-4 flex justify-center"><LangSwitch /></div>
        </div>
      </div>
    );
  }
  const submit = async (e) => {
    e.preventDefault();
    const r = await run(async () => {
      try { return await api.post(status.needsSetup ? '/setup' : '/login', { ...f, code: need2fa ? f.code : undefined, lang }); }
      catch (err) { if (err.data?.needs_2fa && !need2fa) { setNeed2fa(true); return null; } throw err; } // 1ª vez: só abre o campo do código, sem aviso de erro
    });
    if (r) { setToken(r.token, f.remember); onAuth(); }
  };
  return (
    <div className="flex min-h-screen items-center justify-center bg-gradient-to-br from-brand-900 via-brand-700 to-brand-500 p-4">
      <form onSubmit={submit} className="w-full max-w-md rounded-2xl bg-white p-7 shadow-2xl">
        <div className="mb-5 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-brand-600 text-lg font-bold text-white">F</div>
          <div><div className="text-lg font-semibold text-slate-900">Fluxo</div><div className="text-xs text-slate-500">{t('Simple finance and accounting')}</div></div>
        </div>
        <div className="mb-4 flex justify-end"><LangSwitch /></div>
        {((status.needsSetup && status.billing) || status.multi) && <p className="mb-3 rounded-lg bg-brand-50 p-3 text-sm text-brand-700">{t('New here?')} <a className="font-semibold underline" href="/pricing">{t('Choose a plan to get started')}</a></p>}
        <h1 className="mb-4 text-base font-semibold">{status.needsSetup ? t('Create your owner account') : status.company ? t('Sign in to {0}', [status.company]) : t('Sign in')}</h1>
        <div className="space-y-3">
          {status.needsSetup && <><Field label={t('Company name')}><Input value={f.company_name} onChange={set('company_name')} placeholder={t('My Company LLC')} /></Field><Field label={t('Currency')}><Select value={f.currency} onChange={set('currency')}>{['USD', 'EUR', 'GBP', 'CAD', 'MXN'].map((c) => <option key={c}>{c}</option>)}</Select></Field><Field label={t('Plan')} hint={t('You can change it later in Settings')}><Select value={f.plan} onChange={set('plan')}><option value="free">Free — $0</option><option value="starter">Starter — $29</option><option value="essentials">Essentials — $65</option><option value="plus">Plus — $109</option><option value="advanced">Advanced — $269</option></Select></Field><Field label={t('Your name')}><Input required value={f.name} onChange={set('name')} /></Field></>}
          <Field label={t('Email')}><Input type="email" required autoComplete="username" value={f.email} onChange={set('email')} /></Field>
          <Field label={t('Password')} hint={status.needsSetup ? t('At least 8 characters') : ''}><Input type="password" required minLength={status.needsSetup ? 8 : 1} autoComplete={status.needsSetup ? 'new-password' : 'current-password'} value={f.password} onChange={set('password')} /></Field>
          {need2fa && !status.needsSetup && <Field label={t('Verification code')} hint={t('6-digit code from your authenticator app, or a recovery code')}><Input autoFocus inputMode="text" autoComplete="one-time-code" value={f.code} onChange={set('code')} /></Field>}
          {!status.needsSetup && <label className="flex items-center gap-2 text-sm text-slate-600"><input type="checkbox" data-testid="remember-me" checked={f.remember} onChange={set('remember')} />{' '}{t('Keep me signed in on this device')}</label>}
          {status.needsSetup && <label className="flex items-center gap-2 text-sm text-slate-600"><input type="checkbox" checked={f.demo} onChange={set('demo')} />{' '}{t('Load sample data (6 months of activity)')}</label>}
        </div>
        <Button className="mt-5 w-full" disabled={busy}>{busy ? t('Please wait…') : status.needsSetup ? t('Get started') : t('Sign in')}</Button>
        {ssoError && <p className="mt-3 rounded-lg bg-rose-50 p-3 text-sm text-rose-700" data-testid="sso-error">{tr(ssoError)}</p>}
        {!status.needsSetup && <button type="button" data-testid="sso-button" className="btn btn-ghost mt-3 w-full" onClick={() => (f.email ? (window.location.href = `/api/sso/start?email=${encodeURIComponent(f.email)}`) : alert(t('Type your email first, then choose single sign-on.')))}>{t('Sign in with single sign-on')}</button>}
        <div className="mt-4 flex justify-center text-center"><InstallApp /></div>
        {!status.needsSetup && <a href="/forgot" className="mt-3 block text-center text-sm text-brand-700 hover:underline">{t('Forgot your password?')}</a>}
        {!status.needsSetup && <button type="button" data-testid="force-refresh" onClick={forceRefresh} className="mt-2 block w-full text-center text-xs text-slate-500 underline">{t('App not updating or old login stuck? Update now')}</button>}
        <LegalLinks className="mt-4 text-center text-slate-500" />
        <SupportLine className="mt-2 text-slate-500" />
      </form>
    </div>
  );
}

/** Item do menu. Se o recurso da página exige plano acima do atual, o item continua aí, ganha o SELO do plano e abre a janelinha. */
function NavItem({ to, label, linkClass }) {
  const gate = NAV_GATES[to];
  const g = usePlanGate(gate);
  return (
    <NavLink to={to} className={linkClass} data-nav={to} data-plan-locked={g.locked ? g.minPlan : undefined} aria-haspopup={g.locked ? 'dialog' : undefined}
      onClick={g.locked ? (e) => { e.preventDefault(); g.open(); } : undefined}>
      {label}{g.locked && <PlanBadge gate={gate} inherit />}
    </NavLink>
  );
}

const NAV = [
  { to: '/', label: t('Dashboard'), icon: '◧', read: 'reports', end: true },
  { to: '/assistant', label: t('Assistant'), icon: '☑', read: 'reports' },
  { to: '/reminders', label: t('Reminders'), icon: '◔', read: 'settings', bell: true },
  { group: t('Sales'), items: [['/invoices', t('Invoices'), 'sales'], ['/estimates', t('Estimates'), 'sales'], ['/credit-memos', t('Credit memos'), 'sales'], ['/recurring', t('Recurring'), 'sales'], ['/customers', t('Customers'), 'sales']] },
  { group: t('Purchases'), items: [['/bills', t('Bills'), 'purchases'], ['/purchase-orders', t('Purchase orders'), 'purchases'], ['/expenses', t('Expenses'), 'purchases'], ['/vendors', t('Vendors'), 'sales']] },
  { group: t('Banking'), items: [['/connections', t('Connected banks'), 'banking'], ['/banking', t('Transactions & reconciliation'), 'banking']] },
  { group: t('Management'), items: [['/products', t('Products & inventory'), 'inventory'], ['/projects', t('Projects & time'), 'projects'], ['/payroll', t('Payroll'), 'payroll'], ['/reports', t('Reports'), 'reports'], ['/accounting', t('Accounting'), 'accounting'], ['/assets', t('Fixed assets'), 'accounting'], ['/close', t('Month-end close'), 'accounting']] },
  { to: '/settings', label: t('Settings'), icon: '⚙', read: 'settings' },
];

/** Conta Free ainda sem e-mail confirmado: diz o limite com clareza e deixa pedir o link de novo. */
function ConfirmEmailBanner({ user }) {
  const [run, busy] = useAction();
  const [sent, setSent] = useState(false);
  const c = user.emailConfirm;
  return (
    <div className="no-print mb-4 flex flex-col gap-2 rounded-lg bg-amber-50 p-3 text-sm text-amber-900 sm:flex-row sm:items-center sm:gap-3" role="status" data-testid="confirm-email-banner">
      <span className="min-w-0 flex-1 break-words">{t('Confirm your email ({0}). Until you do, your Free account can create up to {1} invoices.', [user.email, c.invoiceCap])}{' '}{(sent || c.lastSentAt) && t('We sent you a link; check your spam folder too.')}</span>
      <Button variant="ghost" disabled={busy} onClick={async () => { const r = await run(() => api.post('/me/email/resend'), t('Email sent to {0}', [user.email])); if (r) setSent(true); }}>{c.lastSentAt || sent ? t('Send the link again') : t('Send me the link')}</Button>
    </div>
  );
}

function Shell({ user, settings, logout }) {
  const planTheme = usePlanTheme();
  const [open, setOpen] = useState(false);
  const loc = useLocation();
  useEffect(() => setOpen(false), [loc.pathname]);
  useEffect(() => { // menu aberto no celular: Esc fecha e a página de trás não rola
    if (!open) return undefined;
    const esc = (e) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('keydown', esc); document.body.style.overflow = 'hidden';
    return () => { window.removeEventListener('keydown', esc); document.body.style.overflow = ''; };
  }, [open]);
  const can = (m) => user.permissions.read.includes(m);
  const link = ({ isActive }) => `block rounded-lg px-3 py-2.5 text-sm md:py-1.5 ${isActive ? 'bg-white/15 font-medium text-white' : 'text-indigo-100 hover:bg-white/10'}`;
  const [searching, setSearching] = useState(false);
  useEffect(() => { // atalhos: barra (/) ou Ctrl/Cmd+K abrem a busca
    const k = (e) => {
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName) || document.activeElement?.isContentEditable;
      if ((e.key === '/' && !typing && !e.metaKey && !e.ctrlKey) || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k')) { e.preventDefault(); setSearching(true); }
    };
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k);
  }, []);
  const reminders = useReminderCount(loc.pathname);
  const home = can('reports') ? '/' : can('sales') ? '/invoices' : '/settings';
  return (
    <div className="min-h-screen md:flex">
      {/* barra superior (celular): fica abaixo da hora/entalhe do iPhone */}
      <header className="no-print sticky top-0 z-40 flex items-center gap-1 bg-brand-900 px-2 pb-2 text-white safe-top md:hidden">
        <button className="inline-flex h-11 w-11 items-center justify-center rounded-lg text-2xl hover:bg-white/10" onClick={() => setOpen(!open)} aria-label={t('Menu')} aria-expanded={open} aria-controls="sidebar">☰</button>
        <Link to={home} className="flex items-center gap-2 font-semibold"><span className="flex h-7 w-7 items-center justify-center rounded-lg bg-brand-500 text-sm font-bold">F</span>Fluxo</Link>
        <div className="ml-auto flex items-center"><button type="button" onClick={() => setSearching(true)} aria-label={t('Search')} className="inline-flex h-11 w-11 items-center justify-center rounded-lg text-xl hover:bg-white/10">🔍</button>{reminders > 0 && <Link to="/reminders" className="relative inline-flex h-11 w-11 items-center justify-center rounded-lg text-xl hover:bg-white/10" aria-label={t('{0} open reminders', [reminders])}>🔔<span className="absolute right-1 top-1 rounded-full bg-rose-500 px-1.5 text-[11px] font-semibold">{reminders}</span></Link>}<ThemeToggle /></div>
      </header>
      {open && <div className="no-print fixed inset-0 z-40 bg-black/50 md:hidden" onClick={() => setOpen(false)} aria-hidden="true" />}
      <aside id="sidebar" className={`no-print fixed inset-y-0 left-0 z-50 w-72 shrink-0 overflow-y-auto bg-brand-900 p-4 pb-8 safe-top transition-transform md:sticky md:top-0 md:z-30 md:h-screen md:w-60 md:translate-x-0 md:pt-4 ${open ? 'translate-x-0' : '-translate-x-full'}`}>
        <div className="relative mb-6 flex items-center gap-2.5 px-1 pt-1">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-500 font-bold text-white">F</div>
          <div className="min-w-0 flex-1"><div className="font-semibold leading-tight text-white">Fluxo</div><CompanySwitcher name={settings.company_name} role={user.role} /></div>
          <ThemeToggle className="hidden text-white md:inline-flex" />
          <button className="inline-flex h-10 w-10 items-center justify-center rounded-lg text-xl text-white hover:bg-white/10 md:hidden" onClick={() => setOpen(false)} aria-label={t('Close')}>✕</button>
        </div>
        <button type="button" onClick={() => setSearching(true)} className="mb-4 flex w-full items-center gap-2 rounded-lg bg-white/10 px-3 py-2 text-sm text-indigo-100 hover:bg-white/15" aria-label={t('Search')}><span aria-hidden="true">🔍</span><span className="flex-1 text-left">{t('Search…')}</span><kbd className="hidden rounded bg-white/10 px-1.5 text-[11px] md:inline">/</kbd></button>
        <nav className="space-y-4">
          {NAV.map((n, i) => n.group ? (
            <div key={i}>
              {n.items.some(([, , m]) => can(m)) && <div className="mb-1 px-3 text-[11px] font-semibold uppercase tracking-wider text-indigo-300">{n.group}</div>}
              {n.items.filter(([, , m]) => can(m)).map(([to, label]) => <NavItem key={to} to={to} label={label} linkClass={link} />)}
            </div>
          ) : can(n.read) && <NavLink key={n.to} to={n.to} end={n.end} className={link}>{n.label}{n.bell && reminders > 0 && <span className="ml-2 rounded-full bg-rose-500 px-1.5 py-0.5 text-[11px] font-semibold text-white" aria-label={t('{0} open reminders', [reminders])}>{reminders}</span>}</NavLink>)}
        </nav>
        <div className="mt-8 border-t border-white/10 pt-4 text-xs text-indigo-200">
          <div className="font-medium text-white">{user.name}</div><div>{user.email}</div>
          <div className="mt-3"><LangSwitch dark /></div>
          <button onClick={logout} className="mt-3 block underline hover:text-white">{t('Sign out')}</button>
          <InstallApp dark className="mt-3" />
          <SupportNavLink />
        </div>
      </aside>
      {searching && <GlobalSearch onClose={() => setSearching(false)} />}
      <AskFluxo />
      <main className="min-w-0 flex-1 p-4 pb-24 md:p-8 md:pb-24">
        <PlanPreview theme={planTheme} langKey={lang} me={user} />
        {user.role === 'cpa' && <div className="no-print mb-4 rounded-lg bg-sky-50 p-3 text-sm text-sky-800" role="status">{t('You are viewing {0} as an accountant. This access is read-only: you can look at everything, but nothing can be changed.', [settings.company_name])}</div>}
        {user.role === 'owner' && user.emailConfirm?.limited && <ConfirmEmailBanner user={user} />}
        {user.planInfo.billing?.status === 'past_due' && <div className="no-print mb-4 rounded-lg bg-rose-50 p-3 text-sm text-rose-700">{t('Your last payment failed.')} <NavLink to="/settings/plan" className="font-semibold underline">{t('Update your payment method')}</NavLink></div>}
        <Routes>
          <Route path="/" element={can('reports') ? <Dashboard /> : <Navigate to={home} replace />} />
          <Route path="/assistant" element={<Assistant />} />
          <Route path="/reminders" element={<Reminders />} />
          <Route path="/invoices" element={<Docs type="invoice" />} />
          <Route path="/estimates" element={<Docs type="estimate" />} />
          <Route path="/credit-memos" element={<Gate feature="credit_memos"><Docs type="credit" /></Gate>} />
          <Route path="/bills" element={<Gate feature="bills"><Docs type="bill" /></Gate>} />
          <Route path="/purchase-orders" element={<Gate feature="purchase_orders"><Docs type="po" /></Gate>} />
          <Route path="/document/:type/new" element={<DocEditor />} />
          <Route path="/document/:type/:id/edit" element={<DocEditor />} />
          <Route path="/document/:id" element={<DocView />} />
          <Route path="/recurring" element={<Gate feature="recurring"><Recurring /></Gate>} />
          <Route path="/customers" element={<Contacts kind="customer" />} />
          <Route path="/vendors" element={<Contacts kind="vendor" />} />
          <Route path="/expenses" element={<Expenses />} />
          <Route path="/connections/:tab?" element={<Gate feature="bank_feeds"><Connections /></Gate>} />
          <Route path="/banking" element={<Banking />} />
          <Route path="/products" element={<Items />} />
          <Route path="/projects" element={<Gate feature="time_tracking"><Projects /></Gate>} />
          <Route path="/payroll/:tab?" element={<Gate feature="payroll"><Payroll /></Gate>} />
          <Route path="/reports/:report?" element={<Reports />} />
          <Route path="/accounting" element={<Accounting />} />
          <Route path="/assets" element={<Gate feature="fixed_assets"><Assets /></Gate>} />
          <Route path="/close" element={<Gate feature="close_checklist"><Close /></Gate>} />
          <Route path="/settings/:tab?" element={<Settings reloadSettings={settings.reload} />} />
          <Route path="*" element={<Navigate to={home} replace />} />
        </Routes>
      </main>
    </div>
  );
}

export default function App() {
  const [status, setStatus] = useState(null);
  const [user, setUser] = useState(null);
  const [settings, setSettings] = useState(null);
  const loc = useLocation();
  const nav = useNavigate();

  const [ssoError, setSsoError] = useState('');
  useEffect(() => { // voltou do login único: o servidor manda o token (ou o motivo do erro) no fragmento do endereço
    const h = window.location.hash || '';
    const tk = h.match(/sso_token=([^&]+)/)?.[1], er = h.match(/sso_error=([^&]+)/)?.[1];
    if (tk) setToken(decodeURIComponent(tk));
    if (er) setSsoError(decodeURIComponent(er));
    if (tk || er) window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }, []);

  const boot = useCallback(async () => {
    try {
      const st = await api.get('/status'); setStatus(st);
      if (getToken()) {
        try {
          const [me, s] = await Promise.all([api.get('/me'), api.get('/settings')]);
          setFormat(s); setUser(me); setSettings(s);
        } catch { setToken(null); setUser(null); }
      } else setUser(null);
    } catch { setStatus({ error: true }); }
  }, []);
  useEffect(() => { boot(); }, [boot]);
  useEffect(() => { setUnauthorizedHandler(() => { setToken(null); setUser(null); }); }, []);
  const [reauth, setReauth] = useState(null); // pedido pendente de "confirme a senha"
  useEffect(() => { setReauthHandler(() => new Promise((resolve) => setReauth({ resolve }))); return () => setReauthHandler(null); }, []);

  if (loc.pathname === '/forgot') return <ToastProvider><Forgot /></ToastProvider>;
  if (loc.pathname === '/reset') return <ToastProvider><Reset /></ToastProvider>;
  if (loc.pathname === '/terms') return <Legal kind="terms" />;
  if (loc.pathname === '/privacy') return <Legal kind="privacy" />;
  if (loc.pathname === '/confirm-email') return <ToastProvider><ConfirmEmail /></ToastProvider>;
  if (loc.pathname === '/admin') return <ToastProvider><Admin /></ToastProvider>;
  if (loc.pathname === '/pricing') return <Pricing />;
  if (loc.pathname === '/welcome') return <Welcome />;
  if (loc.pathname.startsWith('/accountant/')) return <ToastProvider><Routes><Route path="/accountant/:token" element={<AccountantInvitePage />} /></Routes></ToastProvider>;
  if (loc.pathname.startsWith('/e/')) return <ToastProvider><Routes><Route path="/e/:token" element={<EmployeePortal />} /></Routes></ToastProvider>;
  if (loc.pathname.startsWith('/p/')) return <ToastProvider><Routes><Route path="/p/:token" element={<PublicDoc />} /></Routes></ToastProvider>;
  if (!status) return <Loading />;
  if (status.error) return <div className="p-10 text-center text-rose-600">{t('Could not connect to the server.')}</div>;
  const logout = async () => { try { await api.post('/logout'); } catch { /* ignore */ } setToken(null); setUser(null); setSettings(null); nav('/'); boot(); };
  return (
    <ToastProvider>
      {!user || !settings
        ? <AuthScreen status={status} onAuth={boot} ssoError={ssoError} />
        : <AuthCtx.Provider value={{ user, settings, planInfo: user.planInfo, has: (f) => !!user.planInfo.features[f], refresh: boot, can: (m, w) => user.permissions[w ? 'write' : 'read'].includes(m) }}>
            <AppPlanProvider me={user}>
              <PlanPreviewFrame active={!!(user.owner && user.previewPlan)} bar={<PlanPreviewBar me={user} langKey={lang} />}>
                {user.twofa?.mustSetup
                  ? <ForceSetup onDone={boot} logout={logout} />
                  : <Shell user={user} settings={{ ...settings, reload: async () => { const s = await api.get('/settings'); setFormat(s); setSettings(s); } }} logout={logout} />}
              </PlanPreviewFrame>
            </AppPlanProvider>
            {reauth && <ReauthModal onResult={(okay) => { reauth.resolve(okay); setReauth(null); }} />}
          </AuthCtx.Provider>}
    </ToastProvider>
  );
}
