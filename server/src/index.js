import crypto from 'node:crypto';
import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { all, get, run, insert, tx, getSetting, setSetting, applyLanguage, LANGS, dataDir } from './db.js';
import { soUmaInstancia } from './singleton.js';
import * as tenants from './tenants.js';
import * as auto from './automations.js';
import * as admin from './admin.js';
import * as mailer from './mailer.js';
import { createPhotoImportRouter, startPhotoBilling } from './photoImportRouter.js';
import { sqlitePoolFrom } from './sqlitePool.js';
import * as acc from './accounting.js';
import * as bank from './banking.js';
import * as rep from './reports.js';
import * as pay from './payroll.js';
import * as taxid from './taxid.js';
import { publicBank } from './payrollBank.js';
import { registerPayrollPlanB, sendDepositEmails } from './payrollPlanB.js';
import * as taxWatcher from './taxWatcher.js';
import * as importer from './importer.js';
import * as stax from './salestax.js';
import * as connectMod from './connect.js';
import * as docmail from './docmail.js';
import * as ai from './aiAssist.js';
import { buildExport } from './exportAll.js';
import * as plaidSvc from './plaid.js';
import * as billing from './billing.js';
import { reportLead, marcarUso } from "./harborLead.js";
import { registerGrowth, registerGrowthPublic } from './growth.js';
import { createV1Router, createPairRouter, createPairCode } from './integrations.js';
import * as agency from './agencyTemplate.js';
import { assertFeature, requireFeature, hasFeature, featureMap, currentPlan, hasAddon, setPlan, limitFor, nextPlanWithMore, realPlan, publicGates, publicCatalog, publicAddons, FEATURES, PLAN_ORDER, PLAN_PRICES, PAYROLL_ADDON_PRICE, ENTERPRISE_FROM, ENTERPRISE_INCLUDED_COMPANIES, ENTERPRISE_EXTRA_COMPANY } from './plans.js';
import { registerAccountants, registerAccountantsPublic } from './accountants.js';
import * as accPack from './accountantPack.js';
import * as gbill from './groupBilling.js';
import * as assistant from './assistant.js';
import * as askMod from './ask.js';
import * as portal from './employeePortal.js';
import * as utah from './payrollUtah.js';
import { requireAdmin as payrollAdmin, requireReview, logFile, sendFile } from './payrollPlanB.js';
import { cleanPerms, authenticate, requireAuth, can, audit, MODULES, effectivePerms, hashPassword, verifyPassword, createSession, endSession, publicUser, ROLES, rateLimitLogin, clearAttempts, listUsers } from './auth.js';
import * as twofa from './twofa.js';
import { applyPreview, blockInPreview, isPlatformOwner } from './owner.js';
import * as emailConfirm from './emailConfirm.js';
import * as cleanup from './cleanup.js';
import * as backup from './backup.js';

const { HttpError, today, isDate, cents } = acc;
/** Versão dos textos legais (Termos e Privacidade) mostrados no cadastro; muda quando o advogado revisar. */
const LEGAL_VERSION = 'draft-2026-10-21';
const bad = (m) => new HttpError(400, m);
export const app = express();
app.disable('x-powered-by');
if (process.env.FLUXO_TRUST_PROXY === '1') app.set('trust proxy', 1); // atrás de um proxy (Render, Fly...): usa o IP real nos limites de tentativas
// cabeçalhos de segurança: sem iframes de terceiros, sem scripts de fora (só o app e o Plaid Link), sem adivinhar tipo de arquivo
const CSP = "default-src 'self'; script-src 'self' https://cdn.plaid.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https:; connect-src 'self' https://*.plaid.com; frame-src https://cdn.plaid.com https://*.plaid.com; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";
app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  next();
});
app.get('/healthz', (_req, res) => { const h = backup.health(); res.status(h.ok ? 200 : 503).set('Cache-Control', 'no-store').json(h); }); // para monitoramento: versão, banco, backup
app.use(express.json({ limit: '4mb', verify: (req, _res, buf) => { req.rawBody = buf; } })); // rawBody: assinatura dos webhooks
/** Modo multi-empresa: o token tem a forma "empresa.token"; escolhe o banco da empresa antes de qualquer consulta. */
const multi = () => tenants.multiEnabled();
const splitRef = (ref) => { const i = String(ref).indexOf('.'); return i < 0 ? ['', String(ref)] : [String(ref).slice(0, i), String(ref).slice(i + 1)]; };
const tokenOf = (req) => { const h = req.headers.authorization || ''; return h.startsWith('Bearer ') ? h.slice(7) : ''; };
app.use((req, _res, next) => {
  if (!multi()) return next();
  const [slug, raw] = splitRef(tokenOf(req));
  if (!tenants.tenantExists(slug)) return next();
  if (tenants.isSuspended(slug)) return next(new HttpError(403, 'This account is suspended. Please contact support.'));
  req.headers.authorization = `Bearer ${raw}`;
  tenants.inTenant(slug, next);
});
/** Rotas públicas (link de documento): o link traz a empresa antes do token. */
const publicTenant = (req, _res, next) => {
  if (!multi()) return next();
  const [slug, raw] = splitRef(req.params.token);
  if (!tenants.tenantExists(slug)) return next(new HttpError(404, 'Document not found'));
  req.params.token = raw;
  tenants.inTenant(slug, next);
};
const withSlug = (token) => (multi() && tenants.currentSlug() ? `${tenants.currentSlug()}.${token}` : token);
app.use(authenticate);
app.use(applyPreview(PLAN_ORDER)); // "ver como plano": só vale para o dono da plataforma (OWNER_EMAILS); para os demais o cabeçalho X-Preview-Plan é ignorado

const api = express.Router();
const wrap = (fn) => (req, res, next) => { try { Promise.resolve(fn(req, res)).catch(next); } catch (e) { next(e); } };
const ok = (res, data) => res.json(data);
const id = (req) => { const n = Number(req.params.id); if (!Number.isInteger(n)) throw bad('Invalid ID'); return n; };
const need = (v, msg) => { if (v === undefined || v === null || String(v).trim() === '') throw bad(msg); return v; };
const range = (req) => {
  const t = today();
  const from = req.query.from || t.slice(0, 4) + '-01-01', to = req.query.to || t;
  if (!isDate(from) || !isDate(to) || from > to) throw bad('Invalid period');
  return [from, to];
};

/* ---------------------------------- auth ---------------------------------- */
api.get('/status', wrap((_req, res) => ok(res, multi()
  ? { needsSetup: false, multi: true, company: '', billing: billing.stripeConfigured(), requirePayment: false, recovery: mailer.recoveryReady(), confirmEmail: emailConfirm.confirmationAvailable() }
  : { needsSetup: !get('SELECT 1 FROM users LIMIT 1'), company: getSetting('company_name'), billing: billing.stripeConfigured(), requirePayment: process.env.FLUXO_REQUIRE_PAYMENT === '1', recovery: mailer.recoveryReady(), confirmEmail: false })));

/** Idioma/moeda, nome da empresa e o usuário dono — dentro do banco da empresa atual. Usado pelo cadastro (/setup) e pelo bootstrapOwner(). */
function createOwnerUser({ company_name, name, email, password, lang, currency, verified = true }) {
  applyLanguage(lang, { currency: ['USD', 'EUR', 'GBP', 'CAD', 'MXN'].includes(currency) ? currency : undefined });
  if (company_name) setSetting('company_name', company_name);
  return insert(`INSERT INTO users(name,email,password_hash,role,email_verified_at) VALUES(?,?,?,'owner',${verified ? 'CURRENT_TIMESTAMP' : 'NULL'})`, name.trim(), email.trim().toLowerCase(), hashPassword(password));
}

/** Conta de dono criada na subida do servidor (BOOTSTRAP_OWNER_EMAIL + BOOTSTRAP_OWNER_PASSWORD), sem passar pelo navegador.
 * Usa o mesmo createOwnerUser() do cadastro. Idempotente: se o e-mail já tem conta, não faz nada (nunca troca a senha).
 * Plano 'enterprise' + folha de pagamento (o topo, sem os limites do Free: 5 faturas/mês, 1 usuário). Não há "teste grátis" neste produto. */
export function bootstrapOwner(env = process.env) {
  const email = String(env.BOOTSTRAP_OWNER_EMAIL || '').trim().toLowerCase();
  const password = String(env.BOOTSTRAP_OWNER_PASSWORD || '');
  if (!email || !password) return false;
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || password.length < 8) { console.error('bootstrap owner skipped: BOOTSTRAP_OWNER_EMAIL is not a valid email or the password is shorter than 8 characters'); return false; }
  const company_name = String(env.BOOTSTRAP_OWNER_COMPANY || 'My Company').trim().slice(0, 120);
  const lang = LANGS.includes(env.BOOTSTRAP_OWNER_LANG) ? env.BOOTSTRAP_OWNER_LANG : 'en';
  const name = String(env.BOOTSTRAP_OWNER_NAME || 'Owner').trim().slice(0, 100);
  const make = () => { setPlan({ plan: 'enterprise', payroll: true }); createOwnerUser({ company_name, name, email, password, lang }); };
  // Recuperar o acesso: com BOOTSTRAP_OWNER_RESET=1, se este e-mail JÁ é dono de uma conta, a senha dele passa a ser BOOTSTRAP_OWNER_PASSWORD
  // (as sessões abertas caem). Só quem controla as variáveis do servidor consegue isso. Remova a variável depois de entrar, senão toda subida repete.
  if (String(env.BOOTSTRAP_OWNER_RESET || '') === '1') {
    const reset = () => {
      const u = get("SELECT id, name FROM users WHERE email=? AND role='owner' AND active=1", email);
      if (!u) return false;
      tx(() => {
        run('UPDATE users SET password_hash=? WHERE id=?', hashPassword(password), u.id);
        run('DELETE FROM sessions WHERE user_id=?', u.id);
        run('INSERT INTO audit_log(user_id,user_name,action,entity,entity_id,detail) VALUES(?,?,?,?,?,?)', u.id, u.name, 'reset', 'user', u.id, 'owner password reset at server start (BOOTSTRAP_OWNER_RESET)');
      });
      return true;
    };
    let done = false;
    if (!multi()) done = reset();
    else { const slug = tenants.slugForEmail(email); done = slug ? !!tenants.inTenant(slug, reset) : false; }
    if (done) { console.log(`bootstrap owner: password reset for ${email}. Remove BOOTSTRAP_OWNER_RESET now, or every restart repeats it`); return true; }
  }
  if (!multi()) {
    if (get('SELECT 1 FROM users LIMIT 1')) { console.log('bootstrap owner: this installation already has users, nothing created'); return false; } // instalação própria: só quando ainda não há ninguém (mesma regra do /setup)
    tx(make);
  } else {
    const slug = tenants.createTenant({ name: company_name, ownerEmail: email });
    if (!slug) { console.log(`bootstrap owner: an account for ${email} already exists, left unchanged`); return false; } // o e-mail já tem conta
    try { tenants.inTenant(slug, () => tx(make)); } catch (e) { tenants.dropTenant(slug); throw e; }
  }
  console.log(`bootstrap owner created for ${email}`);
  return true;
}

api.post('/setup', wrap(async (req, res) => {
  if (multi()) rateLimitLogin(`signup|${req.ip}`); // cada chamada cria uma empresa nova: limita por IP
  else if (get('SELECT 1 FROM users LIMIT 1')) throw new HttpError(403, 'System is already set up');
  // quem pagou pela landing page chega aqui com a sessão do Stripe; o servidor confirma o pagamento antes de aceitar
  let paid = null;
  if (req.body.checkout_session_id) paid = await billing.verifyCheckoutSession(req.body.checkout_session_id);
  else if (!multi() && process.env.FLUXO_REQUIRE_PAYMENT === '1' && req.body.plan !== 'free') throw new HttpError(402, 'Payment required'); // o plano gratuito nunca exige pagamento
  const { company_name, name, email, password, demo, currency } = req.body;
  const lang = LANGS.includes(req.body.lang) ? req.body.lang : 'en';
  // código de afiliado (?ref=CODE na página de preços, ou vindo da sessão do Stripe): só é gravado no cadastro da empresa, nada mais usa isso.
  const ref = String(req.body.ref || req.query.ref || paid?.ref || '').trim().slice(0, 64) || undefined;
  need(name, 'Enter your name'); need(email, 'Enter the email');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(email).trim())) throw bad('Enter a valid email');
  if (!password || password.length < 8) throw bad('The password must be at least 8 characters');
  const provision = () => {
    if (multi()) { if (!paid) setPlan({ plan: 'free', payroll: false }); } // hospedado: sem pagamento confirmado, só o plano gratuito (e sem o complemento de folha, que o banco novo traz ligado por padrão)
    else if (req.body.plan) setPlan({ plan: req.body.plan });
    // hospedado e gratuito: o e-mail ainda precisa ser confirmado (quem pagou, ou quem instala o próprio servidor, já nasce confirmado)
    const uid = createOwnerUser({ company_name, name, email, password, lang, currency, verified: !(multi() && !paid) });
    if (multi()) setSetting('terms_accepted', `${new Date().toISOString()}|${LEGAL_VERSION}`); // o cadastro mostra "ao continuar, você aceita os Termos e a Privacidade"
    if (paid?.subscription) billing.applySubscription(paid.subscription);
    if (demo && !paid) import('./seed.js').then((m) => m.loadDemo(lang)).catch((e) => console.error('seed', e));
    return { token: withSlug(createSession(uid)), user: publicUser(get('SELECT * FROM users WHERE id=?', uid)) };
  };
  // Tell Harbor about the new account (fire-and-forget; never delays or breaks the signup).
  const tellHarbor = () => reportLead({ name, email, company: company_name, notes: paid ? 'Paid signup (checkout)' : (multi() ? 'Free plan signup' : 'Self-hosted setup') });
  if (!multi()) { const out = provision(); tellHarbor(); return ok(res, out); }
  if (paid?.customer && tenants.slugForLink('stripe_customer', paid.customer)) throw new HttpError(409, 'This purchase already has an account. Sign in instead.');
  const slug = tenants.createTenant({ name: company_name, ownerEmail: email, referralCode: ref });
  if (!slug) throw new HttpError(409, 'Email already registered');
  let out;
  try { out = tenants.inTenant(slug, provision); } catch (e) { tenants.dropTenant(slug); throw e; }
  tellHarbor();
  // confirmação de e-mail (só hospedado e gratuito, e só se o servidor sabe mandar e-mail); falhar aqui nunca desfaz o cadastro
  let confirmation = 'not_needed';
  if (!paid) {
    if (!emailConfirm.confirmationAvailable()) confirmation = 'unavailable';
    else confirmation = await tenants.inTenant(slug, async () => { try { await emailConfirm.sendConfirmation(get("SELECT * FROM users WHERE role='owner' ORDER BY id LIMIT 1"), { slug, lang }); return 'sent'; } catch { return 'failed'; } });
  }
  ok(res, { ...out, emailConfirmation: confirmation });
}));

/** O link do e-mail abre a página /confirm-email?token=...; ela chama aqui (POST, para que um antivírus que só "abre" o link não confirme por engano). */
api.post('/confirm-email', wrap((req, res) => {
  rateLimitLogin(`confirm|${req.ip}`);
  const [slug, raw] = multi() ? splitRef(req.body?.token || '') : ['', String(req.body?.token || '')];
  const go = () => emailConfirm.confirmToken(raw);
  if (multi()) { if (!tenants.tenantExists(slug) || tenants.isSuspended(slug)) throw new HttpError(400, 'This link is invalid or has expired. Sign in and ask for a new one.'); ok(res, tenants.inTenant(slug, go)); } else ok(res, go());
}));

api.post('/login', wrap((req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  rateLimitLogin(email + '|' + req.ip);
  const attempt = () => {
    const u = get('SELECT * FROM users WHERE email=? AND active=1', email);
    if (!u || !verifyPassword(String(req.body.password || ''), u.password_hash)) throw new HttpError(401, 'Incorrect email or password');
    twofa.enforceAtLogin(u, req.body.code); // com 2FA ligado, pede o código do aplicativo (ou um código de recuperação)
    clearAttempts(email + '|' + req.ip);
    return { token: withSlug(createSession(u.id)), user: publicUser(u) };
  };
  if (!multi()) return ok(res, attempt());
  const slug = tenants.slugForEmail(email);
  if (!slug) throw new HttpError(401, 'Incorrect email or password');
  if (tenants.isSuspended(slug)) throw new HttpError(403, 'This account is suspended. Please contact support.');
  ok(res, tenants.inTenant(slug, attempt));
}));

/* --------------------- trocar de empresa (um login para várias) --------------------- */
// A pessoa liga os logins que são dela (provando com e-mail e senha da outra empresa, ou criando a empresa nova daqui)
// e depois troca de empresa pelo menu, sem sair. Cada empresa continua com a sua contabilidade, banco e usuários.
const loginRef = (u) => ({ slug: tenants.currentSlug(), user_id: u.id, email: u.email, verified: !!u.email_verified_at });
api.get('/me/companies', requireAuth, wrap((req, res) => {
  if (!multi()) return ok(res, { enabled: false, companies: [] });
  const slug = tenants.currentSlug();
  const list = tenants.personCompanies(slug, req.user.id);
  ok(res, { enabled: true, current: slug, companies: list.length ? list.map((c) => ({ slug: c.slug, name: c.name, suspended: c.status === 'suspended' })) : [{ slug, name: tenants.tenantName(slug) }] });
}));
api.post('/me/companies/link', requireAuth, blockInPreview, wrap((req, res) => {
  if (!multi()) throw bad('Available only with several companies');
  const email = String(req.body?.email || '').trim().toLowerCase();
  rateLimitLogin(`link|${req.user.id}|${req.ip}`);
  const slug = tenants.slugForEmail(email);
  if (!slug || tenants.isSuspended(slug)) throw new HttpError(401, 'Incorrect email or password');
  if (slug === tenants.currentSlug()) throw bad('This login is already this company');
  const me = loginRef(req.user);
  const other = tenants.inTenant(slug, () => {
    const u = get('SELECT * FROM users WHERE email=? AND active=1', email);
    if (!u || !verifyPassword(String(req.body?.password || ''), u.password_hash)) throw new HttpError(401, 'Incorrect email or password');
    twofa.enforceAtLogin(u, req.body?.code);
    return { slug, user_id: u.id, email: u.email, verified: !!u.email_verified_at };
  });
  clearAttempts(`link|${req.user.id}|${req.ip}`);
  tenants.linkLogins(me, other);
  audit(req, 'link', 'company', null, slug);
  ok(res, { slug, name: tenants.tenantName(slug) });
}));
api.post('/me/companies/new', requireAuth, blockInPreview, wrap((req, res) => {
  if (!multi()) throw bad('Available only with several companies');
  rateLimitLogin(`signup|${req.ip}`);
  const name = String(need(req.body?.company_name, 'Enter the company name')).trim().slice(0, 120);
  const password = String(req.body?.password || '');
  if (!verifyPassword(password, req.user.password_hash)) throw new HttpError(401, 'Incorrect password');
  // o login da empresa nova é o seu e-mail com +nome-da-empresa (chega na mesma caixa) e a mesma senha
  const [local, domain] = String(req.user.email).split('@');
  const base = local.split('+')[0];
  let email = `${base}+${tenants.slugify(name)}@${domain}`, i = 2;
  while (tenants.slugForEmail(email)) email = `${base}+${tenants.slugify(name)}${i++}@${domain}`;
  const lang = getSetting('lang', 'en'), currency = getSetting('currency', 'USD');
  const slug = tenants.createTenant({ name, ownerEmail: email });
  if (!slug) throw new HttpError(409, 'Email already registered');
  const verified = !!req.user.email_verified_at;
  let newUserId;
  try {
    newUserId = tenants.inTenant(slug, () => { setPlan({ plan: 'free', payroll: false }); setSetting('terms_accepted', `${new Date().toISOString()}|${LEGAL_VERSION}`); return createOwnerUser({ company_name: name, name: req.user.name, email, password, lang, currency, verified }); });
  } catch (e) { tenants.dropTenant(slug); throw e; }
  tenants.linkLogins(loginRef(req.user), { slug, user_id: newUserId, email, verified });
  audit(req, 'create', 'company', null, slug);
  ok(res, { slug, name, email });
}));
api.post('/me/switch', requireAuth, wrap((req, res) => {
  if (!multi()) throw bad('Available only with several companies');
  const slug = String(req.body?.slug || '');
  const pid = tenants.personOf(tenants.currentSlug(), req.user.id);
  const target = pid && tenants.loginInPerson(pid, slug);
  if (!target || !tenants.tenantExists(slug)) throw new HttpError(404, 'Company not found');
  if (tenants.isSuspended(slug)) throw new HttpError(403, 'This account is suspended. Please contact support.');
  const out = tenants.inTenant(slug, () => {
    const u = get('SELECT * FROM users WHERE id=? AND active=1', target.user_id);
    if (!u) throw new HttpError(403, 'Your access to this company was removed');
    return { token: withSlug(createSession(u.id)), user: publicUser(u) };
  });
  audit(req, 'switch', 'company', null, slug);
  ok(res, out);
}));
api.delete('/me/companies/:slug', requireAuth, wrap((req, res) => {
  const slug = String(req.params.slug);
  const pid = tenants.personOf(tenants.currentSlug(), req.user.id);
  const target = pid && tenants.loginInPerson(pid, slug);
  if (!target) throw new HttpError(404, 'Company not found');
  tenants.unlinkLogin(slug, target.user_id);
  audit(req, 'unlink', 'company', null, slug);
  ok(res, {});
}));

/* ------------------------------ recuperação de senha ------------------------------ */
const sha = (x) => crypto.createHash('sha256').update(x).digest('hex');
/** Pede o link por e-mail. A resposta é sempre a mesma (não revela se o e-mail existe) e o trabalho roda depois dela, para o tempo de resposta também não revelar. */
api.post('/forgot', wrap((req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase().slice(0, 200);
  rateLimitLogin(`forgot|${req.ip}`); rateLimitLogin(`forgot-email|${email}`);
  ok(res, { sent: true });
  if (!mailer.recoveryReady() || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return;
  setImmediate(async () => {
    try {
      const slug = multi() ? tenants.slugForEmail(email) : '';
      if (multi() && (!slug || tenants.isSuspended(slug))) return;
      const job = async () => {
        const u = get('SELECT * FROM users WHERE email=? AND active=1', email);
        if (!u) return;
        const raw = crypto.randomBytes(32).toString('hex');
        run("DELETE FROM password_resets WHERE user_id=? OR expires_at < datetime('now','-1 day')", u.id);
        run("INSERT INTO password_resets(token_hash,user_id,expires_at) VALUES(?,?,datetime('now','+1 hour'))", sha(raw), u.id);
        const link = `${mailer.appUrl()}/reset?token=${encodeURIComponent(slug ? `${slug}.${raw}` : raw)}`;
        const mail = mailer.resetEmail(getSetting('lang', 'en'), link);
        await mailer.sendMail({ to: email, ...mail });
      };
      await (multi() ? tenants.inTenant(slug, job) : job());
    } catch (e) { console.error('password reset email failed:', e.message); }
  });
}));
api.post('/reset', wrap((req, res) => {
  rateLimitLogin(`reset|${req.ip}`);
  const password = String(req.body?.password || '');
  if (password.length < 8) throw bad('The password must be at least 8 characters');
  const [slug, raw] = multi() ? splitRef(req.body?.token || '') : ['', String(req.body?.token || '')];
  const bump = () => {
    const r = get("SELECT * FROM password_resets WHERE token_hash=? AND used_at IS NULL AND expires_at > datetime('now')", sha(raw));
    const u = r && get('SELECT * FROM users WHERE id=? AND active=1', r.user_id);
    if (!u) throw new HttpError(400, 'This link is invalid or has expired. Ask for a new one.');
    tx(() => {
      run('UPDATE users SET password_hash=? WHERE id=?', hashPassword(password), u.id);
      run("UPDATE password_resets SET used_at=datetime('now') WHERE token_hash=?", r.token_hash);
      run('DELETE FROM sessions WHERE user_id=?', u.id); // quem estava logado com a senha antiga sai
    });
    run('INSERT INTO audit_log(user_id,user_name,action,entity,entity_id,detail) VALUES(?,?,?,?,?,?)', u.id, u.name, 'reset', 'user', u.id, 'password reset by email link');
    clearAttempts(`${u.email}|${req.ip}`);
  };
  if (multi()) { if (!tenants.tenantExists(slug) || tenants.isSuspended(slug)) throw new HttpError(400, 'This link is invalid or has expired. Ask for a new one.'); tenants.inTenant(slug, bump); } else bump();
  ok(res, { ok: true });
}));

// painel do administrador da plataforma (só no modo multi-empresa e com FLUXO_ADMIN_EMAIL/PASSWORD definidos)
api.post('/admin/login', wrap((req, res) => { rateLimitLogin(`admin|${req.ip}`); ok(res, { token: admin.adminLogin(req.body?.email, req.body?.password) }); }));
api.get('/admin/overview', admin.requireAdmin, wrap((_req, res) => ok(res, admin.overview())));
api.post('/admin/tenants/:slug/:action', admin.requireAdmin, wrap((req, res) => {
  if (!['suspend', 'resume'].includes(req.params.action) || !tenants.setStatus(req.params.slug, req.params.action === 'suspend' ? 'suspended' : 'active')) throw new HttpError(404, 'Route not found');
  ok(res, { slug: req.params.slug, status: req.params.action === 'suspend' ? 'suspended' : 'active' });
}));
// limpeza de contas Free abandonadas: prévia do que seria avisado/apagado, histórico do que já foi apagado e "rodar agora"
api.get('/admin/cleanup', admin.requireAdmin, wrap(async (_req, res) => ok(res, await cleanup.overview())));
api.post('/admin/cleanup/run', admin.requireAdmin, wrap(async (req, res) => ok(res, await cleanup.runCleanup({ dryRun: !!req.body?.dryRun }))));
// backup de todos os bancos num .zip (a lista mostra os arquivos; a cópia fica na pasta do servidor e quem baixa é o administrador do servidor, não o painel)
api.get('/admin/backups', admin.requireAdmin, wrap((_req, res) => ok(res, { enabled: backup.dailyEnabled(), dir: backup.backupDir(), keep: backup.keepCount(), files: backup.listBackups() })));
api.post('/admin/backups/run', admin.requireAdmin, wrap((_req, res) => { const r = backup.runBackup(); ok(res, { name: path.basename(r.file), bytes: r.bytes, databases: r.manifest.files.length }); }));
api.get('/admin/enabled', wrap((_req, res) => ok(res, { enabled: admin.adminEnabled() })));

// visualização pública de documento (link compartilhável)
/* ------------------------- portal do funcionário (link pessoal, sem senha) ------------------------- */
const portalEmp = (req) => {
  const e = hasFeature('payroll') ? portal.employeeByToken(req.params.token) : null;
  if (!e) throw new HttpError(404, 'This link is not valid anymore. Ask your employer for a new one.');
  return e;
};
api.get('/public/employee/:token', publicTenant, wrap((req, res) => { res.set('Cache-Control', 'no-store'); ok(res, portal.portalData(portalEmp(req))); }));
api.get('/public/employee/:token/stub/:run', publicTenant, wrap((req, res) => { res.set('Cache-Control', 'no-store'); ok(res, portal.paystub(portalEmp(req), Number(req.params.run))); }));
api.post('/public/employee/:token/w4', publicTenant, wrap((req, res) => { const e = portalEmp(req); rateLimitLogin(`w4|${e.id}`); ok(res, portal.submitW4(e, req.body)); }));
api.post('/public/employee/:token/contact', publicTenant, wrap((req, res) => { const e = portalEmp(req); rateLimitLogin(`contact|${e.id}`); portal.updateContact(e, req.body || {}); ok(res, portal.portalData(portal.employeeByToken(req.params.token))); }));
api.post('/public/employee/:token/time-off', publicTenant, wrap((req, res) => { const e = portalEmp(req); rateLimitLogin(`pto|${e.id}`); portal.requestTimeOff(e, req.body || {}); ok(res, portal.portalData(e)); }));
api.delete('/public/employee/:token/time-off/:rid', publicTenant, wrap((req, res) => { const e = portalEmp(req); portal.cancelTimeOff(e, Number(req.params.rid)); ok(res, portal.portalData(e)); }));
api.get('/public/doc/:token', publicTenant, wrap((req, res) => {
  const row = get("SELECT id FROM docs WHERE share_token=? AND type IN ('invoice','estimate','credit')", req.params.token);
  if (!row) throw new HttpError(404, 'Document not found');
  const d = acc.loadDoc(row.id);
  const c = taxid.publicTaxId(get('SELECT name,email,phone,tax_id,address FROM contacts WHERE id=?', d.contact_id));
  const company = Object.fromEntries(all('SELECT key,value FROM settings').filter((s) => ['company_name', 'currency', 'locale', 'invoice_footer', 'company_tax_id', 'company_address', 'company_email', 'company_phone', 'company_logo', 'brand_color'].includes(s.key)).map((s) => [s.key, s.value]));
  const { share_token, created_by, ...safe } = d;
  const achPending = d.type === 'invoice' && d.balance > 0 && connectMod.achPending(d.id);
  const payOnline = hasFeature('online_payments') && getSetting('connect_ready', '0') === '1' && d.type === 'invoice' && d.balance > 0 && ['sent', 'partial'].includes(d.status) && !achPending;
  ok(res, { doc: safe, customer: c, company, payOnline, achPending });
}));

// o cliente aceita um orçamento pelo link público (assinatura digitada)
api.post('/public/doc/:token/accept', publicTenant, wrap((req, res) => {
  rateLimitLogin(`accept|${req.params.token}|${req.ip}`);
  const row = get("SELECT id,status,number FROM docs WHERE share_token=? AND type='estimate'", req.params.token);
  if (!row) throw new HttpError(404, 'Document not found');
  const who = String(req.body.name || '').trim().slice(0, 120);
  if (who.length < 2) throw bad('Type your full name to accept');
  if (!['sent', 'draft'].includes(row.status)) throw bad('This estimate can no longer be accepted');
  run("UPDATE docs SET status='accepted', accepted_by=?, accepted_at=? WHERE id=?", who, new Date().toISOString(), row.id);
  run("INSERT INTO audit_log(user_name,action,entity,entity_id,detail) VALUES(?,?,?,?,?)", who, 'accept', 'estimate', row.id, `${row.number} (public link)`);
  ok(res, { status: 'accepted' });
}));

// webhooks do Plaid: validados pela assinatura JWT (ES256) quando o servidor tem chaves reais.
// PLAID_WEBHOOK_VERIFY=0 desliga a conferência, e isso NÃO vale em produção desde 24/12/2026: a
// variável era um atalho para teste, mas gravada por engano no servidor de verdade ela abriria a
// rota para qualquer um na internet — dava para disparar sincronização (que a Plaid cobra do dono) e
// marcar o banco de um cliente como revogado. Em produção a assinatura é obrigatória, ponto.
const pularAssinaturaPlaid = () => process.env.PLAID_WEBHOOK_VERIFY === '0' && process.env.NODE_ENV !== 'production';
api.post('/plaid/webhook', wrap(async (req, res) => {
  if (plaidSvc.plaidConfigured() && !pularAssinaturaPlaid()) await plaidSvc.verifyWebhook(req.rawBody || Buffer.from(''), req.headers['plaid-verification']);
  else if (plaidSvc.plaidMode() !== 'demo') throw new HttpError(404, 'Route not found');
  if (!multi()) return ok(res, await plaidSvc.handleWebhook(req.body || {}));
  const slug = tenants.slugForLink('plaid_item', req.body?.item_id);
  ok(res, slug ? await tenants.inTenant(slug, () => plaidSvc.handleWebhook(req.body || {})) : { ignored: true });
}));

// Stripe: eventos assinados (HMAC-SHA256) que mantêm o plano da empresa sincronizado com a assinatura
api.post('/stripe/webhook', wrap(async (req, res) => {
  billing.verifyStripeSignature(req.rawBody || Buffer.from(''), req.headers['stripe-signature']);
  if (!multi()) return ok(res, await billing.handleStripeEvent(req.body));
  const o = req.body?.data?.object || {}, ref = (x) => (typeof x === 'string' ? x : x?.id);
  const slug = [o.client_reference_id && tenants.tenantExists(o.client_reference_id) ? o.client_reference_id : null, tenants.slugForLink('stripe_subscription', String(o.object === 'subscription' ? o.id : ref(o.subscription) || '')), tenants.slugForLink('stripe_customer', ref(o.customer))].find(Boolean);
  ok(res, slug ? await tenants.inTenant(slug, () => billing.handleStripeEvent(req.body)) : { ignored: true }); // compra de quem ainda não tem empresa: o cadastro aplica a assinatura depois
}));
// Plano anual: 12 mensalidades com 10% de desconto, ao centavo (mesma conta que o Stripe usa para criar o preço).
const yearlyPrices = () => Object.fromEntries(Object.entries(PLAN_PRICES).map(([k, v]) => [k, billing.priceFor(v, 'year')]));
const payrollYearly = () => ({ base: billing.priceFor(PAYROLL_ADDON_PRICE.base, 'year'), perEmployee: billing.priceFor(PAYROLL_ADDON_PRICE.perEmployee, 'year') });
api.get('/public/plans', wrap((_req, res) => ok(res, { configured: billing.stripeConfigured(), needsSetup: multi() || !get('SELECT 1 FROM users LIMIT 1'), order: PLAN_ORDER, prices: PLAN_PRICES, enterpriseFrom: ENTERPRISE_FROM, enterpriseIncluded: ENTERPRISE_INCLUDED_COMPANIES, enterpriseExtra: ENTERPRISE_EXTRA_COMPANY, enterpriseExtraYearly: billing.priceFor(ENTERPRISE_EXTRA_COMPANY, 'year'), salesEmail: process.env.FLUXO_SALES_EMAIL || '', payrollPrice: PAYROLL_ADDON_PRICE, yearlyPrices: yearlyPrices(), payrollYearlyPrice: payrollYearly(), annualDiscount: billing.ANNUAL_DISCOUNT, catalog: publicCatalog(yearlyPrices()), gates: publicGates(), addons: publicAddons(payrollYearly()) })));
api.post('/public/checkout', wrap(async (req, res) => {
  rateLimitLogin(`checkout|${req.ip}`);
  if (!multi() && get('SELECT 1 FROM users LIMIT 1')) throw new HttpError(403, 'This installation already has an account. Sign in to change your plan.');
  const email = String(req.body.email || '').trim().toLowerCase();
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw bad('Enter a valid email');
  const ref = String(req.body.ref || '').trim().slice(0, 64) || undefined;
  ok(res, await billing.createCheckout({ plan: req.body.plan, payroll: !!req.body.payroll, origin: billing.originOf(req), email: email || undefined, signup: true, ref, interval: req.body.interval }));
}));
api.get('/public/signup', wrap(async (req, res) => {
  if (!multi() && get('SELECT 1 FROM users LIMIT 1')) return ok(res, { alreadySetup: true });
  if (req.query.plan === 'free') return ok(res, { email: '', plan: 'free', payroll: false, confirmEmail: emailConfirm.confirmationAvailable() });
  const v = await billing.verifyCheckoutSession(req.query.session_id);
  if (multi() && v.customer && tenants.slugForLink('stripe_customer', v.customer)) return ok(res, { alreadySetup: true });
  ok(res, { email: v.email, plan: v.plan, payroll: v.payroll, ...(v.ref ? { ref: v.ref } : {}) });
}));

// Invisível para o cliente — lido só pelo Harbor (admin interno) para saber como está a empresa que veio de um
// código de afiliado, protegido por uma chave compartilhada em vez de login (mesmo contrato usado por
// Binder/Parcel/Ledger/Rex/BuildFlow/CoolFlow nos seus respectivos /api/billing/admin-summary).
api.get('/affiliate/tenant-summary', wrap(async (req, res) => {
  const adminKey = process.env.ADMIN_SUMMARY_KEY;
  if (!adminKey || req.headers['x-admin-key'] !== adminKey) return res.status(401).json({ error: 'Not authorized.' });
  const t = tenants.tenantByReferralCode(req.query.code);
  if (!t) return ok(res, { subscribers: [], billingEnabled: false });
  const result = await tenants.inTenant(t.slug, async () => {
    const summary = await billing.subscriptionSummary();
    if (!summary) return { subscribers: [], billingEnabled: billing.stripeConfigured() };
    return { subscribers: [{ email: t.owner_email, plan: currentPlan(), ...summary }], billingEnabled: true };
  });
  ok(res, result);
}));

// Read by Harbor (Impact Digital's admin CRM) with the shared key in X-Admin-Key: one subscriber per company
// (multi-company hosting) or a single row (own install). Same JSON shape as the other products' admin-summary.
const safeEqual = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a ?? '')).digest(), crypto.createHash('sha256').update(String(b ?? '')).digest());
api.get('/admin-summary', wrap((req, res) => {
  const adminKey = process.env.ADMIN_SUMMARY_KEY;
  if (!adminKey) throw new HttpError(503, 'ADMIN_SUMMARY_KEY is not configured on this server.');
  if (!safeEqual(req.headers['x-admin-key'], adminKey)) throw new HttpError(401, 'Not authorized.');
  const row = (email, company, createdAt, suspended) => {
    const plan = currentPlan();
    const b = billing.billingState();
    return {
      email, company, plan,
      status: suspended ? 'suspended' : (b.status || (plan === 'free' ? 'free' : 'manual')),
      interval: plan === 'free' ? null : (b.interval || 'month'),
      amount: b.interval === 'year' ? billing.annualPrice(plan) : (PLAN_PRICES[plan] ?? null),
      payroll: hasAddon('payroll'),
      currentPeriodEnd: b.periodEnd || null,
      cancelAtPeriodEnd: !!b.cancelAtPeriodEnd,
      canceledAt: null,
      createdAt: createdAt || null,
    };
  };
  const subscribers = multi()
    ? tenants.listTenants().slice().reverse().map((t) => tenants.inTenant(t.slug, () => row(t.owner_email, t.name, t.created_at, t.status === 'suspended')))
    : (get('SELECT 1 FROM users LIMIT 1') ? [row(getSetting('company_email', '') || get('SELECT email FROM users ORDER BY id LIMIT 1')?.email || '', getSetting('company_name', ''), null, false)] : []);
  ok(res, { subscribers, billingEnabled: billing.stripeConfigured() });
}));

registerGrowthPublic(api, { wrap, ok, publicTenant, withSlug });
registerAccountantsPublic(api, { wrap, ok, publicTenant, withSlug });
api.use(requireAuth);
// Avisa o Harbor que a pessoa abriu uma tela (13/12/2026): e o que separa "nunca entrou" de
// "entrou e parou" no funil do teste gratis. Roda depois da resposta sair; no maximo uma
// marcacao por tela por hora. So o e-mail e o nome da tela saem daqui.
api.use(marcarUso((req) => (req.user && req.user.email) || ""));
// Contador convidado (papel "cpa"): só leitura, só nas áreas de números. Fora disto nada passa, nem por engano em uma rota nova.
const CPA_READ = /^\/(me|plan|status|settings|accounts|contacts|items|doc|docs|expenses|journal|ledger|banking|plaid\/(overview|activity|insights)|budgets|classes|close|dashboard|payroll|projects|recurring|reminders|reports|search|tax|time|assets|approvals|ai\/status|email\/status)(\/|$)/;
const CPA_WRITE = /^\/(logout|me\/password|me\/reauth|me\/2fa\/(setup|enable|disable|recovery))$/; // só a própria conta: sair, senha e 2FA
api.use((req, _res, next) => {
  if (req.user?.role !== 'cpa') return next();
  const reading = req.method === 'GET' || req.method === 'HEAD';
  const allowed = reading ? CPA_READ.test(req.path) && !/\/tax-id$/.test(req.path) : CPA_WRITE.test(req.path);
  next(allowed ? undefined : new HttpError(403, 'Your accountant access is read-only'));
});
api.use(twofa.setupGate); // com "2FA obrigatório", quem ainda não ativou só vê a tela de ativação
twofa.registerTwoFactor(api, { wrap, ok, can, audit, listUsers });
registerGrowth(api, { wrap, ok, can, requireFeature, audit, id, withSlug, multi });
registerAccountants(api, { wrap, ok, twofa, id, multi });
api.post('/logout', wrap((req, res) => { endSession(req.headers.authorization.slice(7)); ok(res, {}); }));
const planInfo = () => ({ enterpriseFrom: ENTERPRISE_FROM, enterpriseIncluded: ENTERPRISE_INCLUDED_COMPANIES, enterpriseExtra: ENTERPRISE_EXTRA_COMPANY, plan: currentPlan(), payroll: hasAddon('payroll'), features: featureMap(), minimum: FEATURES, order: PLAN_ORDER, prices: PLAN_PRICES, payrollPrice: PAYROLL_ADDON_PRICE, yearlyPrices: yearlyPrices(), payrollYearlyPrice: payrollYearly(), annualDiscount: billing.ANNUAL_DISCOUNT, enterpriseExtraYearly: billing.priceFor(ENTERPRISE_EXTRA_COMPANY, 'year'), lockDate: getSetting('lock_date', ''), billing: billing.billingState(), limits: { bank_connections: limitFor('bank_connections'), invoices_per_month: limitFor('invoices_per_month'), users: limitFor('users'), invoices_used: invoicesThisMonth() }, nextPlan: Object.fromEntries(['bank_connections', 'invoices_per_month', 'users', 'accountants', 'group_companies'].map((n) => [n, nextPlanWithMore(n)])) });
api.post('/me/email/resend', wrap(async (req, res) => {
  if (req.user.email_verified_at) return ok(res, { confirmed: true });
  rateLimitLogin(`resend|${req.user.id}|${req.ip}`);
  await emailConfirm.sendConfirmation(req.user, { slug: multi() ? tenants.currentSlug() : '', lang: getSetting('lang', 'en') });
  ok(res, { sentTo: req.user.email });
}));
api.get('/me', wrap((req, res) => ok(res, { ...publicUser(req.user), emailConfirm: emailConfirm.stateFor(req.user), tenant: multi() ? tenants.currentSlug() : '', planInfo: planInfo(), owner: isPlatformOwner(req.user), previewPlan: req.previewPlan || null, realPlan: realPlan(), catalog: publicCatalog(yearlyPrices()), gates: publicGates(currentPlan()), addons: publicAddons(payrollYearly()), twofa: twofa.twofaState(req.user), reauthOn: twofa.reauthOn() })));
api.get('/plan', wrap((_req, res) => ok(res, planInfo())));
api.put('/plan', can('users', true), blockInPreview, wrap((req, res) => {
  if (getSetting('billing_managed', '0') === '1' && process.env.FLUXO_ALLOW_MANUAL_PLAN !== '1') throw new HttpError(403, 'Your plan is managed by your subscription. Use Upgrade or Manage billing.');
  // Hospedado com cobrança ligada: ninguém sobe de plano sozinho sem assinar (senão o plano pago sairia de graça). Descer para o Free pode.
  if (multi() && billing.stripeConfigured() && process.env.FLUXO_ALLOW_MANUAL_PLAN !== '1' && req.body.plan !== undefined && req.body.plan !== 'free' && req.body.plan !== currentPlan()) throw new HttpError(402, 'Subscribe to this plan to use it.');
  setPlan({ plan: req.body.plan, payroll: req.body.payroll }); audit(req, 'update', 'settings', null, `plan ${currentPlan()}`); ok(res, planInfo()); }));
api.post('/me/password', wrap((req, res) => {
  if (!verifyPassword(String(req.body.current || ''), req.user.password_hash)) throw bad('Current password is incorrect');
  if (!req.body.next || req.body.next.length < 8) throw bad('The new password must be at least 8 characters');
  run('UPDATE users SET password_hash=? WHERE id=?', hashPassword(req.body.next), req.user.id);
  audit(req, 'password', 'user', req.user.id);
  ok(res, {});
}));

/* ------------------------------- configurações ---------------------------- */
const PUBLIC_SETTINGS = ['timezone', 'lock_date', 'company_logo', 'brand_color', 'lang', 'payroll_suta_rate', 'payroll_suta_base', 'company_name', 'company_tax_id', 'company_address', 'company_email', 'company_phone', 'currency', 'locale', 'invoice_prefix', 'estimate_prefix', 'bill_prefix', 'default_tax_rate', 'default_terms_days', 'invoice_footer'];
api.get('/settings', can('settings'), wrap((_req, res) => ok(res, Object.fromEntries(PUBLIC_SETTINGS.map((k) => [k, getSetting(k)])))));
api.put('/settings', can('settings', true), wrap((req, res) => {
  if ('company_logo' in req.body && req.body.company_logo !== '' && !(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(req.body.company_logo) && req.body.company_logo.length <= 400_000)) throw bad('Logo must be a PNG, JPEG or WebP under 300 KB');
  if ('brand_color' in req.body && !/^#[0-9a-fA-F]{6}$/.test(req.body.brand_color)) throw bad('Invalid color');
  if ('timezone' in req.body && !acc.TIMEZONES.includes(req.body.timezone)) throw bad('Invalid time zone');
  if ((req.body.company_logo && req.body.company_logo !== getSetting('company_logo', '')) || (req.body.brand_color && req.body.brand_color !== getSetting('brand_color', ''))) assertFeature('branding');
  for (const k of PUBLIC_SETTINGS) if (k !== 'lock_date' && k in req.body) setSetting(k, req.body[k]);
  audit(req, 'update', 'settings'); ok(res, {});
}));

api.get('/users', can('users'), wrap((_req, res) => ok(res, { users: listUsers(), roles: ROLES, customRoles: hasFeature('custom_roles') ? all('SELECT id,name FROM roles ORDER BY name') : [] })));
api.post('/users', can('users', true), twofa.requireFresh, wrap((req, res) => {
  const { name, email, password } = req.body;
  const userCap = limitFor('users');
  if (userCap !== null && get("SELECT COUNT(*) n FROM users WHERE active=1 AND role<>'cpa'").n >= userCap) throw new HttpError(402, 'Your plan includes one user. Upgrade to add more.', { feature: 'users', required: 'starter' });
  const custom = req.body.custom_role_id ? Number(req.body.custom_role_id) : null;
  if (custom) { assertFeature('custom_roles'); if (!get('SELECT 1 FROM roles WHERE id=?', custom)) throw bad('Invalid role'); }
  let perms = null;
  if (req.body.perms) { assertFeature('user_access'); perms = JSON.stringify(cleanPerms(req.body.perms)); }
  const role = custom || perms ? 'viewer' : req.body.role;
  need(name, 'Enter the name'); need(email, 'Enter the email');
  if (!ROLES[role]) throw bad('Invalid role');
  if (!password || password.length < 8) throw bad('Password must be at least 8 characters');
  if (get('SELECT 1 FROM users WHERE email=?', email.trim().toLowerCase())) throw bad('Email already registered');
  if (multi() && !tenants.registerEmail(email, tenants.currentSlug())) throw bad('Email already registered');
  const uid = insert('INSERT INTO users(name,email,password_hash,role,custom_role_id,custom_perms,email_verified_at) VALUES(?,?,?,?,?,?,CURRENT_TIMESTAMP)', name.trim(), email.trim().toLowerCase(), hashPassword(password), role, custom, perms);
  audit(req, 'create', 'user', uid, `${email} (${role})`); ok(res, publicUser(get('SELECT * FROM users WHERE id=?', uid)));
}));
api.put('/users/:id', can('users', true), twofa.requireFresh, wrap((req, res) => {
  const uid = id(req); const u = get("SELECT * FROM users WHERE id=? AND role<>'cpa'", uid); // contadores convidados são geridos na aba Contador
  if (!u) throw new HttpError(404, 'User not found');
  let custom = u.custom_role_id, perms = u.custom_perms;
  if ('custom_role_id' in req.body) { custom = req.body.custom_role_id ? Number(req.body.custom_role_id) : null; if (custom) { assertFeature('custom_roles'); if (!get('SELECT 1 FROM roles WHERE id=?', custom)) throw bad('Invalid role'); } }
  const newRole = req.body.role || null;
  if (req.body.perms) { assertFeature('user_access'); perms = JSON.stringify(cleanPerms(req.body.perms)); custom = null; }       // acesso por aba escolhido
  else if (custom || newRole || req.body.perms === null) perms = null;                                                          // escolher um papel (ou limpar) substitui o acesso por aba
  const role = custom || perms ? 'viewer' : (newRole ?? u.role), active = req.body.active ?? !!u.active;
  if (!ROLES[role]) throw bad('Invalid role');
  if (u.role === 'owner' && (role !== 'owner' || !active) && get('SELECT COUNT(*) AS n FROM users WHERE role=\'owner\' AND active=1').n <= 1) throw bad('At least one active owner is required');
  run('UPDATE users SET name=?, role=?, custom_role_id=?, custom_perms=?, active=? WHERE id=?', req.body.name || u.name, role, custom, perms, active ? 1 : 0, uid);
  if (req.body.password) { if (req.body.password.length < 8) throw bad('Password must be at least 8 characters'); run('UPDATE users SET password_hash=? WHERE id=?', hashPassword(req.body.password), uid); }
  if (!active) run('DELETE FROM sessions WHERE user_id=?', uid);
  audit(req, 'update', 'user', uid, `${u.email} → ${role}${active ? '' : ' (inactive)'}`); ok(res, publicUser(get('SELECT * FROM users WHERE id=?', uid)));
}));
api.get('/audit', can('users'), requireFeature('audit_log'), wrap((_req, res) => ok(res, all('SELECT * FROM audit_log ORDER BY id DESC LIMIT 300'))));

/* ---------------------------------- contas -------------------------------- */
api.get('/accounts', can('accounting'), wrap((_req, res) => ok(res, all(`SELECT a.*,
  COALESCE((SELECT SUM(debit-credit) FROM journal_lines WHERE account_id=a.id),0) AS net FROM accounts a ORDER BY code`)
  .map((a) => ({ ...a, balance: ['asset', 'expense'].includes(a.type) ? a.net : -a.net })))));
// listagem leve (sem permissão de contabilidade) para seletores
api.get('/accounts/lookup', wrap((_req, res) => ok(res, all('SELECT id,code,name,type,subtype FROM accounts WHERE active=1 ORDER BY code'))));
api.post('/accounts', can('accounting', true), wrap((req, res) => {
  const { code, name, type, subtype = '' } = req.body;
  need(code, 'Enter the code'); need(name, 'Enter the name');
  if (!['asset', 'liability', 'equity', 'income', 'expense'].includes(type)) throw bad('Invalid type');
  if (get('SELECT 1 FROM accounts WHERE code=?', code)) throw bad('Code already exists');
  const nid = insert('INSERT INTO accounts(code,name,type,subtype) VALUES(?,?,?,?)', code, name, type, ['bank', 'credit_card', 'fixed_asset', 'loan', ''].includes(subtype) ? subtype : '');
  audit(req, 'create', 'account', nid, `${code} ${name}`); ok(res, get('SELECT * FROM accounts WHERE id=?', nid));
}));
api.put('/accounts/:id', can('accounting', true), wrap((req, res) => {
  const aid = id(req); const a = get('SELECT * FROM accounts WHERE id=?', aid);
  if (!a) throw new HttpError(404, 'Account not found');
  const dupe = req.body.code && get('SELECT 1 FROM accounts WHERE code=? AND id<>?', req.body.code, aid);
  if (dupe) throw bad('Code already exists');
  if (a.is_system && req.body.active === false) throw bad('System accounts cannot be deactivated');
  run('UPDATE accounts SET code=?, name=?, active=? WHERE id=?', req.body.code || a.code, req.body.name || a.name, req.body.active === undefined ? a.active : (req.body.active ? 1 : 0), aid);
  audit(req, 'update', 'account', aid); ok(res, get('SELECT * FROM accounts WHERE id=?', aid));
}));
api.delete('/accounts/:id', can('accounting', true), wrap((req, res) => {
  const aid = id(req); const a = get('SELECT * FROM accounts WHERE id=?', aid);
  if (!a) throw new HttpError(404, 'Account not found');
  if (a.is_system) throw bad('System accounts cannot be deleted');
  if (get('SELECT 1 FROM journal_lines WHERE account_id=? LIMIT 1', aid)) throw bad('The account has entries; deactivate it instead of deleting it');
  run('DELETE FROM accounts WHERE id=?', aid); audit(req, 'delete', 'account', aid, a.name); ok(res, {});
}));

// Modelo de plano de contas (hoje: agência de seguros com conta de custódia). Só acrescenta contas; nunca apaga nem renomeia.
api.get('/accounts/templates', can('accounting'), wrap((_req, res) => ok(res, { templates: [agency.templateStatus()], trust: agency.trustSummary() })));
api.post('/accounts/templates/insurance-agency', can('accounting', true), wrap((req, res) => {
  const r = agency.applyTemplate({ operatingAccountId: req.body?.operating_account_id });
  audit(req, 'apply', 'account_template', null, `insurance agency: +${r.created.length} accounts`); ok(res, r);
}));
api.get('/journal', can('accounting'), wrap((req, res) => {
  const [from, to] = range(req);
  const entries = all('SELECT * FROM journal_entries WHERE date>=? AND date<=? ORDER BY date DESC, id DESC LIMIT 500', from, to);
  for (const e of entries) e.lines = all('SELECT jl.*, a.code, a.name FROM journal_lines jl JOIN accounts a ON a.id=jl.account_id WHERE entry_id=? ORDER BY jl.id', e.id);
  ok(res, entries);
}));
api.post('/journal', can('accounting', true), wrap((req, res) => {
  const e = acc.postEntry({ date: req.body.date, memo: req.body.memo || '', lines: req.body.lines || [], user_id: req.user.id });
  audit(req, 'create', 'journal', e, req.body.memo); ok(res, { id: e });
}));
api.delete('/journal/:id', can('accounting', true), wrap((req, res) => {
  const jid = id(req); const e = get('SELECT * FROM journal_entries WHERE id=?', jid);
  if (!e) throw new HttpError(404, 'Entry not found');
  if (e.source_type !== 'manual') throw bad('Automatic entries are undone from their source document');
  if (get('SELECT 1 FROM journal_lines WHERE entry_id=? AND reconciliation_id IS NOT NULL', jid)) throw bad('A reconciled entry cannot be deleted');
  run('DELETE FROM journal_entries WHERE id=?', jid); audit(req, 'delete', 'journal', jid, e.memo); ok(res, {});
}));
api.get('/ledger/:id', can('accounting'), wrap((req, res) => { const [from, to] = range(req); const g = rep.generalLedger(id(req), from, to); if (!g) throw new HttpError(404, 'Account not found'); ok(res, g); }));

/* --------------------------------- contatos ------------------------------- */
api.get('/contacts', can('sales'), wrap((req, res) => {
  const kind = req.query.kind;
  const rows = all(`SELECT c.*,
    COALESCE((SELECT SUM(total-paid) FROM docs WHERE contact_id=c.id AND type='invoice' AND status IN ('sent','partial')),0) AS receivable,
    COALESCE((SELECT SUM(total-paid) FROM docs WHERE contact_id=c.id AND type='bill' AND status IN ('open','partial')),0) AS payable
    FROM contacts c WHERE active=1 ORDER BY name`);
  ok(res, (kind ? rows.filter((c) => c.kind === kind || c.kind === 'both') : rows).map(taxid.publicTaxId));
}));
const contactFields = (b, cur) => {
  need(b.name, 'Enter the name'); if (!['customer', 'vendor', 'both'].includes(b.kind || 'customer')) throw bad('Invalid type');
  const is1099 = b.is_1099 && hasFeature('contractors_1099') ? 1 : 0;
  // SSN/EIN: gravado criptografado; prestador 1099 exige 9 números; mascarado vindo da tela mantém o que já existe
  const tax = taxid.prepareTaxId(b.tax_id, cur?.tax_id, { strict: !!is1099 && (b.kind || 'customer') !== 'customer' });
  // imposto sobre vendas (só faz sentido para clientes): isento, estado e alíquota padrão; sem os campos na requisição, mantém o que já existe
  const exempt = b.tax_exempt === undefined ? (cur?.tax_exempt ?? 0) : (b.tax_exempt ? 1 : 0);
  const exemptNote = b.tax_exempt_note === undefined ? (cur?.tax_exempt_note ?? '') : String(b.tax_exempt_note || '').slice(0, 80);
  const taxState = b.tax_state === undefined ? (cur?.tax_state ?? '') : stax.cleanState(b.tax_state);
  const rateId = b.tax_rate_id === undefined ? (cur?.tax_rate_id ?? null) : (b.tax_rate_id ? Number(b.tax_rate_id) : null);
  if (rateId && !get('SELECT 1 FROM tax_rates WHERE id=?', rateId)) throw bad('Choose a valid sales tax rate');
  return [b.kind || 'customer', b.name.trim(), b.email || '', b.phone || '', tax, b.address || '', b.notes || '', Number.isInteger(+b.terms_days) ? +b.terms_days : 15, is1099, exempt, exemptNote, taxState, rateId];
};
api.post('/contacts', can('sales', true), wrap((req, res) => {
  const nid = insert('INSERT INTO contacts(kind,name,email,phone,tax_id,address,notes,terms_days,is_1099,tax_exempt,tax_exempt_note,tax_state,tax_rate_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)', ...contactFields(req.body));
  audit(req, 'create', 'contact', nid, req.body.name); ok(res, taxid.publicTaxId(get('SELECT * FROM contacts WHERE id=?', nid)));
}));
api.put('/contacts/:id', can('sales', true), wrap((req, res) => {
  const cid = id(req); const cur = get('SELECT * FROM contacts WHERE id=?', cid); if (!cur) throw new HttpError(404, 'Contact not found');
  run('UPDATE contacts SET kind=?,name=?,email=?,phone=?,tax_id=?,address=?,notes=?,terms_days=?,is_1099=?,tax_exempt=?,tax_exempt_note=?,tax_state=?,tax_rate_id=? WHERE id=?', ...contactFields(req.body, cur), cid);
  audit(req, 'update', 'contact', cid); ok(res, taxid.publicTaxId(get('SELECT * FROM contacts WHERE id=?', cid)));
}));
// Mostrar o número completo: só o dono, e fica no registro de auditoria (sem o número).
api.get('/contacts/:id/tax-id', can('sales'), wrap((req, res) => {
  if (req.user?.role !== 'owner') throw new HttpError(403, 'Only the owner can view full SSN/EIN numbers');
  const cid = id(req); const c = get('SELECT name, tax_id FROM contacts WHERE id=?', cid); if (!c) throw new HttpError(404, 'Contact not found');
  audit(req, 'reveal', 'tax_id', cid, c.name); res.set('Cache-Control', 'no-store'); ok(res, { tax_id: taxid.open(c.tax_id) });
}));
api.delete('/contacts/:id', can('sales', true), wrap((req, res) => {
  const cid = id(req);
  if (get('SELECT 1 FROM docs WHERE contact_id=? LIMIT 1', cid) || get('SELECT 1 FROM journal_lines WHERE contact_id=? LIMIT 1', cid)) { run('UPDATE contacts SET active=0 WHERE id=?', cid); }
  else run('DELETE FROM contacts WHERE id=?', cid);
  audit(req, 'delete', 'contact', cid); ok(res, {});
}));
api.get('/contacts/:id/statement', can('sales'), wrap((req, res) => {
  const cid = id(req);
  ok(res, { contact: taxid.publicTaxId(get('SELECT * FROM contacts WHERE id=?', cid)), docs: all('SELECT id,type,number,issue_date,due_date,status,total,paid FROM docs WHERE contact_id=? ORDER BY issue_date DESC', cid) });
}));

/* ---------------------------------- itens --------------------------------- */
api.get('/items', can('inventory'), wrap((_req, res) => ok(res, all('SELECT * FROM items WHERE active=1 ORDER BY name'))));
api.get('/items/lookup', wrap((_req, res) => ok(res, all('SELECT id,name,sku,kind,price,cost,tax_rate,track_inventory,qty_on_hand,income_account_id FROM items WHERE active=1 ORDER BY name'))));
const itemFields = (b) => {
  need(b.name, 'Enter the name');
  const kind = b.kind === 'product' ? 'product' : 'service';
  if (kind === 'product' && b.track_inventory) assertFeature('inventory');
  return [b.name.trim(), b.sku || '', kind, cents(b.price || 0), cents(b.cost || 0), kind === 'product' && b.track_inventory ? 1 : 0, Number(b.reorder_point || 0), b.income_account_id || null, Number(b.tax_rate || 0)];
};
api.post('/items', can('inventory', true), wrap((req, res) => {
  const f = itemFields(req.body);
  const nid = insert('INSERT INTO items(name,sku,kind,price,cost,track_inventory,reorder_point,income_account_id,tax_rate) VALUES(?,?,?,?,?,?,?,?,?)', ...f);
  const q = Number(req.body.qty_on_hand || 0);
  if (f[5] && q > 0) acc.adjustStock({ item_id: nid, qty_delta: q, date: today(), offset_account_id: get('SELECT id FROM accounts WHERE subtype=\'capital\' ORDER BY code LIMIT 1')?.id }, req.user);
  audit(req, 'create', 'item', nid, req.body.name); ok(res, get('SELECT * FROM items WHERE id=?', nid));
}));
api.put('/items/:id', can('inventory', true), wrap((req, res) => {
  const iid = id(req); const it = get('SELECT * FROM items WHERE id=?', iid);
  if (!it) throw new HttpError(404, 'Item not found');
  const f = itemFields(req.body);
  // não permite desligar o controle de estoque com saldo
  if (it.track_inventory && !f[5] && it.qty_on_hand !== 0) throw bad('Zero the stock before turning tracking off');
  run('UPDATE items SET name=?,sku=?,kind=?,price=?,cost=?,track_inventory=?,reorder_point=?,income_account_id=?,tax_rate=? WHERE id=?', ...f.slice(0, 4), it.track_inventory ? it.cost : f[4], ...f.slice(5), iid);
  audit(req, 'update', 'item', iid); ok(res, get('SELECT * FROM items WHERE id=?', iid));
}));
api.delete('/items/:id', can('inventory', true), wrap((req, res) => { run('UPDATE items SET active=0 WHERE id=?', id(req)); audit(req, 'delete', 'item', id(req)); ok(res, {}); }));
api.post('/items/:id/adjust', can('inventory', true), requireFeature('inventory'), wrap((req, res) => {
  const r = acc.adjustStock({ item_id: id(req), qty_delta: req.body.qty_delta, date: req.body.date, offset_account_id: req.body.offset_account_id }, req.user);
  audit(req, 'adjust', 'item', id(req), `Δ ${req.body.qty_delta}`); ok(res, r);
}));

/* -------------------------------- documentos ------------------------------ */
const docModule = (type) => (['bill', 'po'].includes(type) ? 'purchases' : 'sales');
const TYPE_FEATURE = { bill: 'bills', po: 'purchase_orders', credit: 'credit_memos' };
const gateType = (type) => { if (TYPE_FEATURE[type]) assertFeature(TYPE_FEATURE[type]); };
api.param('type', (_req, _res, next, val) => { try { gateType(val); next(); } catch (e) { next(e); } });
/** Plano free: limite de faturas novas por mês (conta pela data de criação, não pela data da fatura). */
const invoicesThisMonth = () => get("SELECT COUNT(*) n FROM docs WHERE type='invoice' AND status!='void' AND strftime('%Y-%m',created_at)=strftime('%Y-%m','now')").n;
function assertInvoiceQuota(adding) {
  emailConfirm.assertInvoiceAllowed(adding);
  const cap = limitFor('invoices_per_month');
  if (cap !== null && invoicesThisMonth() + adding > cap) throw new HttpError(402, 'You have reached the invoice limit of your plan this month. Upgrade to create more.', { feature: 'invoices_per_month', required: 'starter' });
}
const typeParam = (req) => { const t = req.params.type; if (!['invoice', 'estimate', 'bill', 'credit', 'po'].includes(t)) throw new HttpError(404, 'Invalid type'); return t; };

// Importar produtos, faturas e contas a pagar em aberto do QuickBooks / Xero / planilha (só o dono): prévia sem gravar e depois a gravação, tudo ou nada.
// (Plano de contas, clientes/fornecedores e saldos de abertura: /migrate/:kind.)
const importOpts = (b) => ({ mapping: b.mapping && typeof b.mapping === 'object' ? b.mapping : {}, source: ['quickbooks', 'xero', 'other'].includes(b.source) ? b.source : 'other', dateFormat: b.dateFormat, asOf: b.asOf, ledgerMode: ['detail', 'post'].includes(b.ledgerMode) ? b.ledgerMode : 'auto' });
api.get('/import/status', can('settings'), wrap((_req, res) => ok(res, importer.importStatus())));
api.post('/import/preview', can('settings', true), wrap((req, res) => {
  const a = importer.analyze(req.body?.kind, req.body?.text, importOpts(req.body || {}));
  ok(res, { ...a, rowCount: a.rows.length, rows: a.rows.slice(0, 8), skippedCount: a.skipped.length, skipped: a.skipped.slice(0, 50), });
}));
api.post('/import/run', can('settings', true), wrap((req, res) => {
  const r = importer.runImport(req.body?.kind, req.body?.text, importOpts(req.body || {}), req.user);
  audit(req, 'import', String(req.body?.kind), null, JSON.stringify({ source: req.body?.source || 'other', created: r.created, updated: r.updated, skipped: r.skipped }));
  ok(res, r);
}));
api.get('/docs/:type', (req, res, next) => can(docModule(req.params.type))(req, res, next), wrap((req, res) => {
  const t = typeParam(req);
  const rows = all(`SELECT d.id,d.type,d.number,d.contact_id,c.name AS contact_name,d.issue_date,d.due_date,d.status,d.total,d.paid,d.total-d.paid AS balance,d.project_id
    FROM docs d JOIN contacts c ON c.id=d.contact_id WHERE d.type=? ORDER BY d.issue_date DESC, d.id DESC LIMIT 1000`, t);
  const td = today();
  ok(res, rows.map((r) => ({ ...r, overdue: ['invoice', 'bill'].includes(t) && ['sent', 'open', 'partial'].includes(r.status) && r.due_date < td && r.balance > 0 })));
}));
api.get('/doc/:id', wrap((req, res) => {
  const d = acc.loadDoc(id(req));
  if (!d) throw new HttpError(404, 'Document not found');
  gateType(d.type); can(docModule(d.type))(req, res, (e) => { if (e) throw e; });
  ok(res, { ...d, group: gbill.info(d) });
}));
/** Depois de mexer numa fatura para outra empresa do grupo, acerta a conta a pagar espelho e devolve a fatura atualizada. */
const groupSynced = (d) => {
  if (!gbill.enabled() || d?.type !== 'invoice') return d;
  gbill.syncInvoice(d.id);
  const n = acc.loadDoc(d.id) || d;
  return { ...n, group: gbill.info(n) };
};
api.post('/doc/:id/group-sync', can('sales', true), wrap((req, res) => { const d = acc.loadDoc(id(req)); if (!d) throw new HttpError(404, 'Document not found'); ok(res, groupSynced(d)); }));
api.post('/docs/invoice/batch', can('sales', true), requireFeature('batch_invoices'), wrap((req, res) => {
  const ids = acc.batchInvoices(req.body, req.user);
  for (const i of ids) gbill.syncInvoice(i);
  audit(req, 'create', 'invoice', null, `batch of ${ids.length}`); ok(res, { ids });
}));
// Cobrança rápida: o cliente recebe de quem for (serviço, venda ou outro) sem montar uma fatura inteira. Vira uma fatura de uma linha,
// emitida, com o link de pagamento pronto. Passa pela mesma contabilidade, pelo mesmo Stripe e pelos mesmos reembolsos das faturas.
api.post('/docs/quick-charge', can('sales', true), wrap(async (req, res) => {
  assertInvoiceQuota(1);
  const b = req.body || {};
  const kind = ['service', 'sale', 'other'].includes(b.kind) ? b.kind : 'service';
  const description = String(need(b.description, 'Enter what you are charging for')).trim().slice(0, 200);
  const amount = Math.round(Number(b.amount_cents));
  if (!Number.isFinite(amount) || amount < 50) throw bad('The amount must be at least $0.50');
  if (amount > 100000000) throw bad('The amount is too large');
  const email = String(b.customer_email || '').trim().slice(0, 200);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad('Invalid customer email');
  const phone = String(b.customer_phone || '').replace(/[^\d+\-().\s]/g, '').trim().slice(0, 25);
  const name = String(b.customer_name || '').trim().slice(0, 150) || (email ? email.split('@')[0] : '') || 'Walk-in customer';
  let contactId = Number(b.contact_id) || 0;
  if (contactId && !get('SELECT 1 FROM contacts WHERE id=?', contactId)) throw bad('Select a contact');
  if (!contactId) {
    const found = get("SELECT id FROM contacts WHERE kind IN ('customer','both') AND lower(name)=lower(?) AND active=1", name);
    contactId = found ? found.id : insert("INSERT INTO contacts(kind,name,email,phone,terms_days) VALUES('customer',?,?,?,0)", name, email, phone);
    if (found && phone && !get("SELECT phone FROM contacts WHERE id=?", contactId)?.phone) run('UPDATE contacts SET phone=? WHERE id=?', phone, contactId);
  }
  const d = acc.saveDoc({ type: 'invoice', contact_id: contactId, issue_date: acc.today(), due_date: acc.today(), post: true, notes: `Quick charge (${kind})`, lines: [{ description, qty: 1, unit_price: amount }] }, req.user);
  audit(req, 'create', d.type, d.id, d.number);
  const link = `${billing.originOf(req)}/p/${withSlug(d.share_token)}`;
  const canPayOnline = hasFeature('online_payments') && getSetting('connect_ready', '0') === '1' && !!getSetting('connect_account_id', '');
  // e-mail: só se o cliente deu e-mail, o servidor tem e-mail configurado e o plano inclui enviar faturas; senão o link é copiado ou enviado por WhatsApp/SMS pela tela
  let emailed = false;
  const to = email || get('SELECT email FROM contacts WHERE id=?', contactId)?.email || '';
  if (to && b.send_email !== false && docmail.emailReady() && hasFeature('email_invoices')) {
    try { const dr = docmail.draftFor(d.id); await docmail.emailDocument(d.id, { to, subject: dr.subject, message: dr.message, attach_pdf: true }, link, req.user); emailed = true; } catch (e) { console.error('quick charge email failed:', e.message); }
  }
  ok(res, { doc: { id: d.id, number: d.number, total: d.total, status: d.status }, link, canPayOnline, emailed });
}));
api.post('/docs/:type', (req, res, next) => can(docModule(req.params.type), true)(req, res, next), wrap((req, res) => {
  const pay = req.params.type === 'invoice' ? req.body.pay_now : null; // recibo de venda: fatura emitida e paga na hora
  if (req.params.type === 'invoice') assertInvoiceQuota(1);
  let d = acc.saveDoc({ ...req.body, id: undefined, type: typeParam(req), post: pay ? true : req.body.post }, req.user);
  if (pay) d = acc.addPayment(d.id, { date: pay.date || d.issue_date, amount: d.total, account_id: pay.account_id, method: pay.method || '', ref: pay.ref || '' }, req.user);
  audit(req, 'create', d.type, d.id, d.number); ok(res, groupSynced(d));
}));
api.put('/doc/:id', wrap((req, res) => {
  const cur = get('SELECT type FROM docs WHERE id=?', id(req));
  if (!cur) throw new HttpError(404, 'Document not found');
  gateType(cur.type); can(docModule(cur.type), true)(req, res, (e) => { if (e) throw e; });
  const d = acc.saveDoc({ ...req.body, id: id(req), type: cur.type }, req.user);
  audit(req, 'update', d.type, d.id, d.number); ok(res, groupSynced(d));
}));
const docAction = (action) => wrap((req, res) => {
  const cur = get('SELECT type,number FROM docs WHERE id=?', id(req));
  if (!cur) throw new HttpError(404, 'Document not found');
  gateType(cur.type); can(docModule(cur.type), true)(req, res, (e) => { if (e) throw e; });
  const d = acc.setDocStatus(id(req), action, req.user);
  audit(req, action, cur.type, d.id, cur.number); ok(res, groupSynced(d));
});
for (const a of ['post', 'void', 'accept', 'decline', 'send']) api.post(`/doc/:id/${a}`, docAction(a));
api.delete('/doc/:id', wrap((req, res) => {
  const cur = get('SELECT type,number FROM docs WHERE id=?', id(req));
  if (!cur) throw new HttpError(404, 'Document not found');
  gateType(cur.type); can(docModule(cur.type), true)(req, res, (e) => { if (e) throw e; });
  acc.deleteDoc(id(req)); audit(req, 'delete', cur.type, id(req), cur.number); ok(res, {});
}));
api.post('/doc/:id/convert-po', can('purchases', true), requireFeature('purchase_orders'), wrap((req, res) => { const d = acc.convertPO(id(req), req.user); audit(req, 'convert', 'po', id(req), `→ ${d.number}`); ok(res, d); }));
api.post('/doc/:id/apply-credit', can('sales', true), wrap((req, res) => { const d = acc.applyCredit(id(req), req.body); audit(req, 'apply', 'credit', d.id, d.number); ok(res, d); }));
api.post('/doc/:id/refund', can('sales', true), wrap((req, res) => { const d = acc.refundCredit(id(req), req.body, req.user); audit(req, 'refund', 'credit', d.id, d.number); ok(res, d); }));
api.delete('/credit-applications/:id', can('sales', true), wrap((req, res) => { const d = acc.removeCreditApplication(id(req)); audit(req, 'delete', 'credit', d.id, d.number); ok(res, d); }));
api.post('/doc/:id/convert', can('sales', true), wrap((req, res) => { assertInvoiceQuota(1); const d = acc.convertEstimate(id(req), req.user); audit(req, 'convert', 'estimate', id(req), `→ ${d.number}`); ok(res, groupSynced(d)); }));
api.post('/doc/:id/payments', wrap((req, res) => {
  const cur = get('SELECT type FROM docs WHERE id=?', id(req));
  if (!cur) throw new HttpError(404, 'Document not found');
  gateType(cur.type); can(docModule(cur.type), true)(req, res, (e) => { if (e) throw e; });
  if (cur.type === 'bill') twofa.assertFresh(req); // pagar conta: pede a senha de novo se a empresa ligou isso
  const d = acc.addPayment(id(req), req.body, req.user);
  audit(req, 'payment', d.type, d.id, `${d.number}: ${req.body.amount}`); ok(res, d);
}));
api.delete('/payments/:id', can('accounting', true), wrap((req, res) => { const d = acc.deletePayment(id(req)); audit(req, 'delete', 'payment', id(req), d.number); ok(res, d); }));

/* ---------------------------------- despesas ------------------------------ */
api.get('/expenses', can('purchases'), wrap((_req, res) => ok(res, all(`SELECT e.id,e.date,e.amount,e.description,e.ref,e.method,e.account_id,e.paid_from_id,e.contact_id,e.project_id,
  a.name AS category, f.name AS paid_from, c.name AS contact_name, e.receipt IS NOT NULL AS has_receipt
  FROM expenses e JOIN accounts a ON a.id=e.account_id JOIN accounts f ON f.id=e.paid_from_id LEFT JOIN contacts c ON c.id=e.contact_id ORDER BY e.date DESC, e.id DESC LIMIT 1000`))));
api.get('/expenses/:id/receipt', can('purchases'), wrap((req, res) => { const e = get('SELECT receipt FROM expenses WHERE id=?', id(req)); if (!e?.receipt) throw new HttpError(404, 'No receipt'); ok(res, { receipt: e.receipt }); }));
api.post('/expenses', can('purchases', true), wrap((req, res) => { const e = acc.saveExpense({ ...req.body, id: undefined }, req.user); audit(req, 'create', 'expense', e.id, `${e.amount}`); ok(res, e); }));
api.put('/expenses/:id', can('purchases', true), wrap((req, res) => { const e = acc.saveExpense({ ...req.body, id: id(req) }, req.user); audit(req, 'update', 'expense', e.id); ok(res, e); }));
api.delete('/expenses/:id', can('purchases', true), wrap((req, res) => { acc.deleteExpense(id(req)); audit(req, 'delete', 'expense', id(req)); ok(res, {}); }));

/* ----------------------------------- banco -------------------------------- */
api.get('/banking/accounts', can('banking'), wrap((_req, res) => ok(res, all(`SELECT a.id,a.code,a.name,a.type,a.subtype,
  COALESCE((SELECT SUM(debit-credit) FROM journal_lines WHERE account_id=a.id),0) AS net,
  (SELECT COUNT(*) FROM bank_txns WHERE account_id=a.id AND status='pending') AS pending,
  (SELECT MAX(statement_date) FROM reconciliations WHERE account_id=a.id) AS last_reconciled
  FROM accounts a WHERE a.active=1 AND ((a.type='asset' AND a.subtype IN ('bank','trust_bank')) OR a.subtype='credit_card') ORDER BY a.code`)
  .map((a) => ({ ...a, balance: a.type === 'asset' ? a.net : -a.net })))));
api.get('/banking/txns', can('banking'), wrap((req, res) => ok(res, bank.listTxns({ status: req.query.status || 'pending', account_id: req.query.account_id }))));
api.post('/banking/import', can('banking', true), wrap((req, res) => { const r = bank.importTxns(Number(req.body.account_id), req.body.rows); audit(req, 'import', 'bank', null, `${r.added} novas`); ok(res, r); }));
api.post('/banking/txns/:id/categorize', can('banking', true), wrap((req, res) => ok(res, bank.categorize(id(req), req.body, req.user))));
api.post('/banking/txns/:id/match', can('banking', true), wrap((req, res) => ok(res, bank.matchTxn(id(req), Number(req.body.line_id)))));
api.post('/banking/txns/:id/undo', can('banking', true), wrap((req, res) => { bank.undoTxn(id(req)); ok(res, {}); }));
api.post('/banking/txns/:id/ignore', can('banking', true), wrap((req, res) => { run('UPDATE bank_txns SET status=\'ignored\' WHERE id=? AND status=\'pending\'', id(req)); ok(res, {}); }));
api.post('/banking/accept-all', can('banking', true), wrap((req, res) => { const r = bank.acceptAllSuggestions(req.body.account_id ? Number(req.body.account_id) : null, req.user, { ai: !!req.body.ai }); audit(req, 'accept-all', 'bank', null, JSON.stringify(r)); ok(res, r); }));
api.get('/banking/rules', can('banking'), wrap((_req, res) => ok(res, all('SELECT r.*, a.name AS account_name FROM bank_rules r JOIN accounts a ON a.id=r.account_id ORDER BY r.id'))));
api.post('/banking/rules', can('banking', true), wrap((req, res) => {
  need(req.body.pattern, 'Enter the text to match'); acc.getAccount(req.body.account_id);
  const nid = insert('INSERT INTO bank_rules(pattern,account_id,contact_id,direction) VALUES(?,?,?,?)', req.body.pattern.trim(), req.body.account_id, req.body.contact_id || null, ['any', 'in', 'out'].includes(req.body.direction) ? req.body.direction : 'any');
  ok(res, { id: nid });
}));
api.delete('/banking/rules/:id', can('banking', true), wrap((req, res) => { run('DELETE FROM bank_rules WHERE id=?', id(req)); ok(res, {}); }));
api.get('/banking/reconcile/:id', can('banking'), wrap((req, res) => ok(res, bank.reconcileState(id(req), req.query.upTo || today()))));
api.post('/banking/reconcile/:id', can('banking', true), wrap((req, res) => { const r = bank.finishReconcile(id(req), req.body, req.user); audit(req, 'reconcile', 'account', id(req), `${r.reconciled} lançamentos`); ok(res, r); }));
api.post('/banking/reconcile/:id/undo', can('banking', true), wrap((req, res) => { ok(res, bank.undoLastReconcile(id(req))); audit(req, 'undo-reconcile', 'account', id(req)); }));
api.post('/transfers', can('banking', true), wrap((req, res) => {
  const amount = cents(req.body.amount); if (amount <= 0) throw bad('Amount must be positive');
  if (req.body.from_id === req.body.to_id) throw bad('Source and destination accounts must be different');
  const e = acc.postEntry({ date: req.body.date || today(), memo: req.body.memo || acc.memoText('transfer'), source_type: 'manual', user_id: req.user.id, lines: [{ account_id: req.body.to_id, debit: amount }, { account_id: req.body.from_id, credit: amount }] });
  audit(req, 'transfer', 'journal', e); ok(res, { id: e });
}));

/* ------------------------------- cobrança (Stripe) ------------------------------- */
api.get('/billing', can('users'), wrap((_req, res) => ok(res, planInfo())));
api.post('/billing/checkout', can('users', true), blockInPreview, wrap(async (req, res) => ok(res, await billing.createCheckout({ plan: req.body.plan, payroll: req.body.payroll === undefined ? hasAddon('payroll') : !!req.body.payroll, origin: billing.originOf(req), interval: req.body.interval }))));
api.post('/billing/change', can('users', true), blockInPreview, wrap(async (req, res) => { await billing.changeSubscription({ plan: req.body.plan, payroll: req.body.payroll }); audit(req, 'update', 'settings', null, `plan ${currentPlan()}`); ok(res, planInfo()); }));
api.post('/billing/portal', can('users', true), blockInPreview, wrap(async (req, res) => ok(res, await billing.createPortal(billing.originOf(req)))));

/* --------------------------- conexão bancária (Plaid) ---------------------------- */
api.use('/plaid', can('banking'), requireFeature('bank_feeds'));
api.get('/plaid/overview', wrap((_req, res) => ok(res, { mode: plaidSvc.plaidMode(), limit: limitFor('bank_connections'), connections: plaidSvc.listConnections() })));
api.post('/plaid/link-token', can('banking', true), wrap(async (req, res) => ok(res, { link_token: await plaidSvc.createLinkToken(req.user, req.body.item_id) })));
api.post('/plaid/exchange', can('banking', true), wrap(async (req, res) => { const c = await plaidSvc.exchangePublicToken(req.body, req.user); audit(req, 'connect', 'bank', null, c.institution_name); ok(res, c); }));
api.post('/plaid/demo', can('banking', true), wrap(async (req, res) => { const c = await plaidSvc.connectDemo(req.user); audit(req, 'connect', 'bank', null, 'Demo Bank'); ok(res, c); }));
api.post('/plaid/sync', can('banking', true), wrap(async (req, res) => {
  // repaired: a pessoa acabou de passar pelo modo de atualização (reconectar ou adicionar contas novas)
  if (req.body.item_id && req.body.repaired) plaidSvc.markRepaired(req.body.item_id);
  ok(res, req.body.item_id ? await plaidSvc.syncItem(req.body.item_id) : { items: await plaidSvc.syncAll() });
}));
api.put('/plaid/accounts/:id', can('banking', true), wrap((req, res) => ok(res, plaidSvc.linkAccount(id(req), { linked_account_id: req.body.linked_account_id, create: !!req.body.create }))));
api.delete('/plaid/items/:itemId', can('banking', true), wrap(async (req, res) => { await plaidSvc.removeItem(req.params.itemId); audit(req, 'disconnect', 'bank', null, req.params.itemId); ok(res, {}); }));
api.get('/plaid/activity', wrap((req, res) => ok(res, plaidSvc.activity(req.query))));
api.get('/plaid/insights', wrap((req, res) => ok(res, plaidSvc.insights(req.query))));

/* ----------------------------- projetos e tempo --------------------------- */
api.use('/projects', requireFeature('time_tracking'));
api.use('/time', requireFeature('time_tracking'));
api.get('/projects', can('projects'), wrap((_req, res) => ok(res, rep.projectProfitability().map((p) => (hasFeature('project_profit') ? p : { ...p, invoiced: 0, costs: 0, profit: 0, profitHidden: true })))));
const projFields = (b) => { need(b.name, 'Enter the name'); return [b.name.trim(), b.contact_id || null, cents(b.hourly_rate || 0), cents(b.budget || 0), ['active', 'completed', 'archived'].includes(b.status) ? b.status : 'active', b.notes || '']; };
api.post('/projects', can('projects', true), wrap((req, res) => { const nid = insert('INSERT INTO projects(name,contact_id,hourly_rate,budget,status,notes) VALUES(?,?,?,?,?,?)', ...projFields(req.body)); audit(req, 'create', 'project', nid, req.body.name); ok(res, { id: nid }); }));
api.put('/projects/:id', can('projects', true), wrap((req, res) => { run('UPDATE projects SET name=?,contact_id=?,hourly_rate=?,budget=?,status=?,notes=? WHERE id=?', ...projFields(req.body), id(req)); ok(res, {}); }));
api.get('/time', can('projects'), wrap((req, res) => {
  const w = []; const p = [];
  if (req.query.project_id) { w.push('t.project_id=?'); p.push(Number(req.query.project_id)); }
  if (req.query.unbilled) w.push('t.billable=1 AND t.invoice_id IS NULL');
  ok(res, all(`SELECT t.*, p.name AS project_name, p.hourly_rate, p.contact_id, u.name AS user_name FROM time_entries t JOIN projects p ON p.id=t.project_id LEFT JOIN users u ON u.id=t.user_id
    ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY t.date DESC, t.id DESC LIMIT 1000`, ...p));
}));
api.post('/time', can('projects', true), wrap((req, res) => {
  const h = Number(req.body.hours); if (!(h > 0 && h <= 24)) throw bad('Hours must be between 0 and 24');
  if (!isDate(req.body.date)) throw bad('Invalid date'); if (!get('SELECT 1 FROM projects WHERE id=?', req.body.project_id)) throw bad('Invalid project');
  ok(res, { id: insert('INSERT INTO time_entries(project_id,user_id,date,hours,description,billable) VALUES(?,?,?,?,?,?)', req.body.project_id, req.user.id, req.body.date, h, req.body.description || '', req.body.billable === false ? 0 : 1) });
}));
api.delete('/time/:id', can('projects', true), wrap((req, res) => { const t = get('SELECT * FROM time_entries WHERE id=?', id(req)); if (t?.invoice_id) throw bad('Hours already invoiced'); run('DELETE FROM time_entries WHERE id=?', id(req)); ok(res, {}); }));
api.post('/projects/:id/invoice-time', can('sales', true), wrap((req, res) => {
  const pid = id(req); const p = get('SELECT * FROM projects WHERE id=?', pid);
  if (!p?.contact_id) throw bad('The project needs a customer');
  const entries = all('SELECT * FROM time_entries WHERE project_id=? AND billable=1 AND invoice_id IS NULL ORDER BY date', pid);
  if (!entries.length) throw bad('There are no hours to invoice');
  if (!p.hourly_rate) throw bad('Set the project hourly rate');
  const terms = get('SELECT terms_days FROM contacts WHERE id=?', p.contact_id).terms_days;
  const d = acc.saveDoc({ type: 'invoice', contact_id: p.contact_id, project_id: pid, issue_date: today(), due_date: acc.addDays(today(), terms), post: false,
    lines: entries.map((t) => ({ description: `${p.name} — ${t.date}${t.description ? ': ' + t.description : ''}`, qty: t.hours, unit_price: p.hourly_rate, tax_rate: Number(getSetting('default_tax_rate', 0)), time_entry_id: t.id })) }, req.user);
  audit(req, 'create', 'invoice', d.id, `horas de ${p.name}`); ok(res, d);
}));

/* ------------------------------- recorrências ----------------------------- */
api.use('/recurring', requireFeature('recurring'));
const recType = (r) => (r.template.type === 'bill' ? 'bill' : 'invoice');
api.get('/recurring', can('sales'), wrap((req, res) => {
  const seeBills = hasFeature('bills') && effectivePerms(req.user).read.includes('purchases');
  ok(res, all('SELECT r.*, c.name AS contact_name FROM recurring r LEFT JOIN contacts c ON c.id=json_extract(r.template,\'$.contact_id\') ORDER BY r.active DESC, r.next_date')
    .map((r) => ({ ...r, template: JSON.parse(r.template) })).map((r) => ({ ...r, type: recType(r) })).filter((r) => r.type === 'invoice' || seeBills));
}));
api.post('/recurring', can('sales', true), wrap((req, res) => {
  const b = req.body; need(b.name, 'Enter a name');
  if (!['weekly', 'monthly', 'quarterly', 'yearly'].includes(b.frequency)) throw bad('Invalid frequency');
  if (!isDate(b.next_date)) throw bad('Invalid next date');
  if (b.end_date && (!isDate(b.end_date) || b.end_date < b.next_date)) throw bad('The end date must be after the first date');
  const type = b.template?.type === 'bill' ? 'bill' : 'invoice';
  if (type === 'bill') { assertFeature('bills'); if (!effectivePerms(req.user).write.includes('purchases')) throw new HttpError(403, 'You do not have permission for this action'); }
  if (!get('SELECT 1 FROM contacts WHERE id=?', b.template?.contact_id)) throw bad(type === 'bill' ? 'Select a vendor' : 'Select the customer');
  if (!b.template.lines?.length) throw bad('Add at least one line');
  const calc = acc.computeLines(type, b.template.lines);
  if (calc.total <= 0) throw bad('The total must be greater than zero');
  if (calc.lines.some((l) => !l.description && !l.item_id)) throw bad('Every line needs a description or an item');
  const nid = insert('INSERT INTO recurring(name,template,frequency,next_date,end_date,auto_post,anchor_day) VALUES(?,?,?,?,?,?,?)', String(b.name).trim().slice(0, 120), JSON.stringify({ ...b.template, type }), b.frequency, b.next_date, b.end_date || null, b.auto_post ? 1 : 0, Number(b.next_date.slice(8)));
  audit(req, 'create', 'recurring', nid, b.name); ok(res, { id: nid });
}));
api.put('/recurring/:id', can('sales', true), wrap((req, res) => {
  const cur = get('SELECT * FROM recurring WHERE id=?', id(req));
  if (!cur) throw new HttpError(404, 'Recurring item not found');
  const b = req.body || {};
  const next = { name: b.name ?? cur.name, frequency: b.frequency ?? cur.frequency, next_date: b.next_date ?? cur.next_date, end_date: 'end_date' in b ? (b.end_date || null) : cur.end_date, auto_post: 'auto_post' in b ? (b.auto_post ? 1 : 0) : cur.auto_post, active: 'active' in b ? (b.active ? 1 : 0) : cur.active };
  if (!String(next.name).trim()) throw bad('Enter a name');
  if (!['weekly', 'monthly', 'quarterly', 'yearly'].includes(next.frequency)) throw bad('Invalid frequency');
  if (!isDate(next.next_date)) throw bad('Invalid next date');
  if (next.end_date && (!isDate(next.end_date) || next.end_date < next.next_date)) throw bad('The end date must be after the first date');
  const anchor = b.next_date ? Number(next.next_date.slice(8)) : cur.anchor_day;
  run("UPDATE recurring SET name=?, frequency=?, next_date=?, end_date=?, auto_post=?, active=?, anchor_day=?, last_error=CASE WHEN ?=1 THEN '' ELSE last_error END WHERE id=?", String(next.name).trim().slice(0, 120), next.frequency, next.next_date, next.end_date, next.auto_post, next.active, anchor, next.active, cur.id);
  audit(req, 'update', 'recurring', cur.id, next.name); ok(res, {});
}));
api.delete('/recurring/:id', can('sales', true), wrap((req, res) => { if (!get('SELECT 1 FROM recurring WHERE id=?', id(req))) throw new HttpError(404, 'Recurring item not found'); run('DELETE FROM recurring WHERE id=?', id(req)); audit(req, 'delete', 'recurring', id(req), ''); ok(res, {}); }));
api.post('/recurring/run', can('sales', true), wrap((req, res) => { const c = acc.runRecurring(today(), req.user); for (const d of c) gbill.syncInvoice(d.id); ok(res, { created: c.length, failed: all("SELECT id,name,last_error FROM recurring WHERE active=1 AND last_error!=''") }); }));


/* ------------------------------ folha de pagamento ------------------------ */
api.use('/payroll', requireFeature('payroll'));
const empFields = (b, cur) => {
  need(b.name, 'Enter the name');
  if (!isDate(b.hire_date)) throw bad('Invalid hire date');
  if (!['hour', 'year'].includes(b.pay_basis)) throw bad('Pay basis must be hourly or annual salary');
  if (!Object.keys(pay.PERIODS).includes(b.frequency)) throw bad('Invalid pay frequency');
  if (!['single', 'married'].includes(b.filing_status)) throw bad('Invalid filing status');
  const rate = cents(b.pay_rate); if (rate <= 0) throw bad('Enter a pay rate');
  const pct = Number(b.state_pct || 0); if (!(pct >= 0 && pct <= 20)) throw bad('State withholding must be between 0% and 20%');
  const st = String(b.state ?? cur?.state ?? '').trim().toUpperCase(), zip = String(b.zip ?? cur?.zip ?? '').trim();
  if (st && !/^[A-Z]{2}$/.test(st)) throw bad('State must be the 2-letter abbreviation');
  if (zip && !/^\d{5}(-?\d{4})?$/.test(zip)) throw bad('Invalid ZIP code');
  const box12 = b.w2_box12_code ?? cur?.w2_box12_code ?? 'D';
  if (!['', 'D', 'E', 'G', 'AA', 'BB'].includes(box12)) throw bad('Invalid W-2 box 12 code');
  return [b.name.trim(), b.email || '', taxid.prepareTaxId(b.tax_id, cur?.tax_id, { strict: true }), b.position || '', b.hire_date, b.pay_basis, rate, b.frequency, b.filing_status, cents(b.credits || 0), cents(b.extra_withholding || 0), pct,
    cents(b.pretax_deduction || 0), cents(b.other_deduction || 0), b.other_deduction_label || '', String(b.address ?? cur?.address ?? '').trim().slice(0, 120), String(b.city ?? cur?.city ?? '').trim().slice(0, 60), st, zip, box12];
};
/** Campos da folha completa (só os que vieram): estado onde trabalha, W-4 passos 2 e 4, data de nascimento, I-9 e férias. */
function saveEmpExtra(eid, b) {
  const set = (col, v) => run(`UPDATE employees SET ${col}=? WHERE id=?`, v, eid);
  if ('work_state' in b) { const ws = String(b.work_state || '').trim().toUpperCase(); if (ws && !/^[A-Z]{2}$/.test(ws)) throw bad('State must be the 2-letter abbreviation'); set('work_state', ws); }
  if ('w4_multiple_jobs' in b) set('w4_multiple_jobs', b.w4_multiple_jobs ? 1 : 0);
  if ('w4_head_of_household' in b) set('w4_head_of_household', b.w4_head_of_household ? 1 : 0);
  for (const k of ['w4_other_income', 'w4_deductions']) if (k in b) { const c = cents(b[k] || 0); if (c < 0) throw bad('Amounts cannot be negative'); set(k, c); }
  for (const k of ['birth_date', 'i9_done_at']) if (k in b) { if (b[k] && !isDate(b[k])) throw bad('Invalid date'); set(k, k === 'birth_date' ? (b[k] || '') : (b[k] || null)); }
  if ('pto_accrual' in b) { const v = Number(b.pto_accrual || 0); if (!(v >= 0 && v <= 80)) throw bad('Time off per pay run must be between 0 and 80 hours'); set('pto_accrual', v); }
  if ('pto_balance' in b) { const v = Number(b.pto_balance || 0); if (!(v >= -400 && v <= 2000)) throw bad('Invalid time off balance'); set('pto_balance', Math.round(v * 100) / 100); }
}
/** Funcionário para a API: SSN mascarado; conta bancária nunca sai (só "tem conta" e, para o dono, o final). */
const publicEmp = (req) => (e) => { const { portal_token, ...rest } = publicBank(taxid.publicTaxId(e), req.user?.role === 'owner'); return { ...rest, has_portal: !!portal_token }; };
api.get('/payroll/employees', can('payroll'), wrap((req, res) => ok(res, all('SELECT * FROM employees ORDER BY active DESC, name').map(publicEmp(req)))));
api.get('/payroll/employees/:id/tax-id', can('payroll'), wrap((req, res) => {
  if (req.user?.role !== 'owner') throw new HttpError(403, 'Only the owner can view full SSN/EIN numbers');
  const eid = id(req); const e = get('SELECT name, tax_id FROM employees WHERE id=?', eid); if (!e) throw new HttpError(404, 'Employee not found');
  audit(req, 'reveal', 'tax_id', eid, e.name); res.set('Cache-Control', 'no-store'); ok(res, { tax_id: taxid.open(e.tax_id) });
}));
api.post('/payroll/employees', can('payroll', true), wrap((req, res) => {
  const nid = insert('INSERT INTO employees(name,email,tax_id,position,hire_date,pay_basis,pay_rate,frequency,filing_status,credits,extra_withholding,state_pct,pretax_deduction,other_deduction,other_deduction_label,address,city,state,zip,w2_box12_code) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', ...empFields(req.body));
  saveEmpExtra(nid, req.body); audit(req, 'create', 'employee', nid, req.body.name); billing.syncPayrollSeats().catch((e) => console.error('billing seats', e.message)); ok(res, publicEmp(req)(get('SELECT * FROM employees WHERE id=?', nid)));
}));
api.put('/payroll/employees/:id', can('payroll', true), wrap((req, res) => {
  const eid = id(req); const curEmp = get('SELECT * FROM employees WHERE id=?', eid); if (!curEmp) throw new HttpError(404, 'Employee not found');
  run('UPDATE employees SET name=?,email=?,tax_id=?,position=?,hire_date=?,pay_basis=?,pay_rate=?,frequency=?,filing_status=?,credits=?,extra_withholding=?,state_pct=?,pretax_deduction=?,other_deduction=?,other_deduction_label=?,address=?,city=?,state=?,zip=?,w2_box12_code=?,active=? WHERE id=?', ...empFields(req.body, curEmp), req.body.active === false ? 0 : 1, eid);
  saveEmpExtra(eid, req.body); audit(req, 'update', 'employee', eid); billing.syncPayrollSeats().catch((e) => console.error('billing seats', e.message)); ok(res, publicEmp(req)(get('SELECT * FROM employees WHERE id=?', eid)));
}));
api.get('/payroll/runs', can('payroll'), wrap((_req, res) => ok(res, all('SELECT * FROM pay_runs ORDER BY pay_date DESC, id DESC LIMIT 200'))));
api.get('/payroll/runs/:id', can('payroll'), wrap((req, res) => { const r = pay.loadRun(id(req)); if (!r) throw new HttpError(404, 'Pay run not found'); ok(res, r); }));
api.post('/payroll/preview', can('payroll'), wrap((req, res) => ok(res, pay.previewRun(req.body, req.body.id || 0))));
api.post('/payroll/runs', can('payroll', true), wrap((req, res) => { const r = pay.saveRun({ ...req.body, id: undefined }, req.user); audit(req, 'create', 'payroll', r.id, `${r.period_start} – ${r.period_end}`); ok(res, r); }));
api.put('/payroll/runs/:id', can('payroll', true), wrap((req, res) => { const r = pay.saveRun({ ...req.body, id: id(req) }, req.user); audit(req, 'update', 'payroll', r.id); ok(res, r); }));
api.post('/payroll/runs/:id/finalize', can('payroll', true), wrap((req, res) => { const r = pay.finalizeRun(id(req), Number(req.body.paid_from_id), req.user); audit(req, 'finalize', 'payroll', r.id, `${r.gross}`); ok(res, r); }));
api.post('/payroll/runs/:id/void', can('payroll', true), wrap((req, res) => { const r = pay.voidRun(id(req)); audit(req, 'void', 'payroll', r.id); ok(res, r); }));
api.delete('/payroll/runs/:id', can('payroll', true), wrap((req, res) => { pay.deleteRun(id(req)); audit(req, 'delete', 'payroll', id(req)); ok(res, {}); }));
api.get('/payroll/liabilities', can('payroll'), wrap((_req, res) => ok(res, pay.liabilities())));
api.post('/payroll/remit', can('payroll', true), wrap((req, res) => { const r = pay.remit(req.body, req.user); audit(req, 'remit', 'payroll', null, `${r.total}`); ok(res, r); }));
api.get('/payroll/reports/summary', can('payroll'), wrap((req, res) => { const [f, t] = range(req); ok(res, pay.payrollSummary(f, t)); }));
api.get('/payroll/reports/941', can('payroll'), wrap((req, res) => ok(res, pay.form941(Number(req.query.year) || new Date().getFullYear(), Number(req.query.quarter) || 1))));
api.get('/payroll/reports/w2', can('payroll'), wrap((req, res) => ok(res, pay.w2Summary(Number(req.query.year) || new Date().getFullYear()))));
registerPayrollPlanB(api, { wrap, ok, can, audit, id });
/* --------- folha completa: Utah (imposto estadual, seguro-desemprego, aviso de contratação), portal do funcionário e férias --------- */
const yearQ = (req) => { const y = Number(req.query.year || req.body?.year) || new Date().getFullYear(); if (y < 2000 || y > 2100) throw bad('Invalid year'); return y; };
api.get('/payroll/utah', can('payroll'), wrap((req, res) => ok(res, utah.overview(yearQ(req)))));
api.put('/payroll/utah/settings', can('payroll', true), payrollAdmin, wrap((req, res) => { const r = utah.saveUtahSettings(req.body || {}); audit(req, 'update', 'utah_settings', null, ''); ok(res, r); }));
api.post('/payroll/utah/filed', can('payroll', true), wrap((req, res) => { const r = utah.markFiled(req.body || {}, req.user); audit(req, 'filed', 'utah', null, `${req.body?.kind} ${req.body?.period}`); ok(res, r); }));
api.delete('/payroll/utah/filed/:kind/:period', can('payroll', true), wrap((req, res) => { utah.unmarkFiled(req.params.kind, req.params.period); audit(req, 'unfiled', 'utah', null, `${req.params.kind} ${req.params.period}`); ok(res, {}); }));
api.post('/payroll/utah/dws-csv', can('payroll', true), payrollAdmin, wrap((req, res) => {
  requireReview(req);
  const y = yearQ(req), q = Number(req.body?.quarter), f = utah.dwsCsv(y, q), name = `utah-dws-wage-list-${y}-Q${q}.csv`;
  logFile(req, 'ut_dws_csv', `${y}-Q${q}`, name, f.text, f.totals);
  sendFile(res, name, 'text/csv; charset=utf-8', Buffer.from(f.text, 'utf8'));
}));
api.post('/payroll/utah/new-hires/:id', can('payroll', true), wrap((req, res) => { const r = utah.markNewHire(id(req), req.body?.date || today(), req.body?.done !== false); audit(req, 'new_hire_report', 'employee', id(req), req.body?.done === false ? 'undo' : 'reported'); ok(res, r); }));
api.post('/payroll/employees/:id/portal', can('payroll', true), wrap((req, res) => { const raw = portal.createLink(id(req)); audit(req, 'portal_link', 'employee', id(req), 'created'); ok(res, { token: withSlug(raw) }); }));
api.delete('/payroll/employees/:id/portal', can('payroll', true), wrap((req, res) => { portal.revokeLink(id(req)); audit(req, 'portal_link', 'employee', id(req), 'revoked'); ok(res, {}); }));
api.get('/payroll/time-off', can('payroll'), wrap((_req, res) => ok(res, portal.listTimeOff())));
api.post('/payroll/time-off/:id', can('payroll', true), wrap((req, res) => { const r = portal.decideTimeOff(id(req), req.body?.decision, req.user, { allowNegative: req.body?.allow_negative === true }); audit(req, r.status, 'time_off', r.id, `${r.hours}h`); ok(res, r); }));
 // depósito direto (NACHA), depósitos federais, 941/940, W-2/EFW2, 1099, vigia das tabelas
api.get('/reports/1099', can('reports'), requireFeature('contractors_1099'), wrap((req, res) => ok(res, pay.report1099(Number(req.query.year) || new Date().getFullYear()))));

/* ------------------- orçamento, classes, papéis, fechamento -------------------- */
api.get('/budgets', can('accounting'), requireFeature('budgets'), wrap((req, res) => {
  const year = Number(req.query.year) || new Date().getFullYear();
  const rows = all("SELECT id, code, name, type FROM accounts WHERE type IN ('income','expense') AND active=1 ORDER BY code").map((a) => {
    const months = Array(12).fill(0);
    for (const b of all('SELECT month, amount FROM budgets WHERE account_id=? AND month LIKE ?', a.id, `${year}-%`)) months[Number(b.month.slice(5, 7)) - 1] = b.amount;
    return { ...a, months };
  });
  ok(res, { year, rows });
}));
api.put('/budgets', can('accounting', true), requireFeature('budgets'), wrap((req, res) => {
  const year = Number(req.body.year); if (!(year >= 2000 && year <= 2100)) throw bad('Invalid period');
  tx(() => {
    for (const r of req.body.rows || []) {
      if (!get("SELECT 1 FROM accounts WHERE id=? AND type IN ('income','expense')", r.account_id)) throw bad('Account not found');
      (r.months || []).slice(0, 12).forEach((v, i) => {
        const month = `${year}-${String(i + 1).padStart(2, '0')}`, amt = cents(v || 0);
        if (amt < 0) throw bad('Amounts cannot be negative');
        if (amt === 0) run('DELETE FROM budgets WHERE account_id=? AND month=?', r.account_id, month);
        else run('INSERT INTO budgets(account_id,month,amount) VALUES(?,?,?) ON CONFLICT(account_id,month) DO UPDATE SET amount=excluded.amount', r.account_id, month, amt);
      });
    }
  });
  audit(req, 'update', 'budget', null, String(year)); ok(res, {});
}));
api.get('/classes', wrap((_req, res) => ok(res, hasFeature('classes') ? all('SELECT * FROM classes ORDER BY name') : [])));
api.post('/classes', can('accounting', true), requireFeature('classes'), wrap((req, res) => {
  need(req.body.name, 'Enter the name');
  if (get('SELECT 1 FROM classes WHERE name=?', req.body.name.trim())) throw bad('A class with this name already exists');
  const nid = insert('INSERT INTO classes(name) VALUES(?)', req.body.name.trim()); audit(req, 'create', 'class', nid, req.body.name); ok(res, get('SELECT * FROM classes WHERE id=?', nid));
}));
api.put('/classes/:id', can('accounting', true), requireFeature('classes'), wrap((req, res) => {
  const c = get('SELECT * FROM classes WHERE id=?', id(req)); if (!c) throw new HttpError(404, 'Class not found');
  run('UPDATE classes SET name=?, active=? WHERE id=?', (req.body.name || c.name).trim(), req.body.active === undefined ? c.active : (req.body.active ? 1 : 0), c.id); ok(res, get('SELECT * FROM classes WHERE id=?', c.id));
}));
const roleBody = (b) => {
  need(b.name, 'Enter the name');
  const clean = (l) => [...new Set((l || []).filter((m) => MODULES.includes(m) && m !== 'settings'))];
  return [b.name.trim(), JSON.stringify(clean(b.read)), JSON.stringify(clean(b.write))];
};
api.get('/roles', can('users'), requireFeature('custom_roles'), wrap((_req, res) => ok(res, { modules: MODULES.filter((m) => m !== 'settings'), roles: all('SELECT * FROM roles ORDER BY name').map((r) => ({ ...r, read: JSON.parse(r.read), write: JSON.parse(r.write) })) })));
api.post('/roles', can('users', true), twofa.requireFresh, requireFeature('custom_roles'), wrap((req, res) => {
  const b = roleBody(req.body); if (get('SELECT 1 FROM roles WHERE name=?', b[0])) throw bad('A role with this name already exists');
  const nid = insert('INSERT INTO roles(name,read,write) VALUES(?,?,?)', ...b); audit(req, 'create', 'role', nid, b[0]); ok(res, { id: nid });
}));
api.put('/roles/:id', can('users', true), twofa.requireFresh, requireFeature('custom_roles'), wrap((req, res) => {
  if (!get('SELECT 1 FROM roles WHERE id=?', id(req))) throw new HttpError(404, 'Role not found');
  run('UPDATE roles SET name=?, read=?, write=? WHERE id=?', ...roleBody(req.body), id(req)); audit(req, 'update', 'role', id(req)); ok(res, {});
}));
api.delete('/roles/:id', can('users', true), requireFeature('custom_roles'), wrap((req, res) => {
  if (get('SELECT 1 FROM users WHERE custom_role_id=?', id(req))) throw bad('Reassign the users of this role first');
  run('DELETE FROM roles WHERE id=?', id(req)); audit(req, 'delete', 'role', id(req)); ok(res, {});
}));
api.put('/lock-date', can('accounting', true), requireFeature('period_lock'), wrap((req, res) => {
  const d = req.body.date || '';
  if (d && !isDate(d)) throw bad('Invalid date');
  setSetting('lock_date', d); audit(req, 'update', 'settings', null, `books closed through ${d || 'none'}`); ok(res, { lockDate: d });
}));

/* -------------------------------- relatórios ------------------------------ */
const REPORT_FEATURE = { 'ap-aging': 'reports_full', 'expenses-by-vendor': 'reports_full', tax: 'reports_full', 'tax-jurisdiction': 'reports_full', 'trial-balance': 'reports_full', inventory: 'inventory', budget: 'budgets', 'pnl-class': 'classes', '1099': 'contractors_1099' };
api.use('/reports/:name', (req, res, next) => { const f = REPORT_FEATURE[req.params.name]; return f ? requireFeature(f)(req, res, next) : next(); });
api.get('/reports/budget', can('reports'), wrap((req, res) => { const [f, t] = range(req); ok(res, rep.budgetVsActual(f, t)); }));
api.get('/reports/pnl-class', can('reports'), wrap((req, res) => { const [f, t] = range(req); ok(res, rep.plByClass(f, t)); }));
api.get('/dashboard', can('reports'), wrap((_req, res) => ok(res, rep.dashboard())));
api.get('/reports/pnl', can('reports'), wrap((req, res) => { const [f, t] = range(req); ok(res, rep.profitAndLoss(f, t, req.query.basis === 'cash' ? 'cash' : 'accrual')); }));
api.get('/reports/balance-sheet', can('reports'), wrap((req, res) => ok(res, rep.balanceSheet(req.query.asof || today()))));
api.get('/reports/trial-balance', can('reports'), wrap((req, res) => ok(res, rep.trialBalance(req.query.asof || today()))));
api.get('/reports/cash-flow', can('reports'), wrap((req, res) => { const [f, t] = range(req); ok(res, rep.cashFlow(f, t)); }));
api.get('/reports/ar-aging', can('reports'), wrap((req, res) => ok(res, rep.aging('receivable', req.query.asof || today()))));
api.get('/reports/ap-aging', can('reports'), wrap((req, res) => ok(res, rep.aging('payable', req.query.asof || today()))));
api.get('/reports/sales-by-customer', can('reports'), wrap((req, res) => { const [f, t] = range(req); ok(res, rep.salesByCustomer(f, t)); }));
api.get('/reports/expenses-by-category', can('reports'), wrap((req, res) => { const [f, t] = range(req); ok(res, rep.expensesByCategory(f, t)); }));
api.get('/reports/expenses-by-vendor', can('reports'), wrap((req, res) => { const [f, t] = range(req); ok(res, rep.expensesByVendor(f, t)); }));
// Levar tudo: ZIP com os dados em CSV, só o dono, sempre (qualquer plano), com confirmação recente de senha e registro na auditoria.
api.get('/export/all.zip', can('users'), twofa.requireFresh, wrap((req, res) => {
  const out = buildExport();
  audit(req, 'export', 'company', null, `${Object.values(out.counts).reduce((s, n) => s + n, 0)} rows`);
  res.setHeader('Content-Type', 'application/zip'); res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`); res.setHeader('Cache-Control', 'no-store');
  res.end(out.buffer);
}));
// Assistente de IA (Essentials em diante, com franquia mensal por plano): sugere categorias do banco, escreve cobranças e explica o período.
api.get('/ai/status', wrap((_req, res) => ok(res, { ...ai.aiStatus(), enabled: hasFeature('ai_assistant') })));
api.post('/ai/categorize', can('banking', true), requireFeature('ai_assistant'), wrap(async (req, res) => { const r = await ai.categorizePending(); audit(req, 'ai', 'bank', null, `categorize ${r.suggested}/${r.considered}`); ok(res, { ...r, status: ai.aiStatus() }); }));
api.post('/ai/collection', can('sales', true), requireFeature('ai_assistant'), wrap(async (req, res) => { const r = await ai.draftCollection(Number(req.body?.doc_id), { tone: req.body?.tone, lang: req.body?.lang }); audit(req, 'ai', 'invoice', Number(req.body?.doc_id), `collection ${r.source}`); ok(res, { ...r, status: ai.aiStatus() }); }));
// "Pergunte ao Fluxo": responde só com os números das empresas que a pessoa vê (cada pergunta com IA conta 1 uso).
api.post('/ai/ask', wrap(async (req, res) => {
  const r = await askMod.ask(String(req.body?.question || '').slice(0, 500), { scope: req.body?.scope, lang: req.body?.lang }, req.user);
  if (r.source === 'ai' || r.source === 'template') audit(req, 'ai', 'ask', null, `${r.companies} company(ies)`);
  ok(res, r);
}));
api.post('/ai/explain', can('reports'), requireFeature('ai_assistant'), wrap(async (req, res) => { const r = await ai.explainPeriod(req.body?.from, req.body?.to, { lang: req.body?.lang }); ok(res, { ...r, status: ai.aiStatus() }); }));
// Imposto sobre vendas: alíquotas com nome, estado de origem, limites de obrigação por estado e os dois relatórios.
api.get('/tax/rates', can('sales'), wrap((_req, res) => ok(res, { rates: stax.listRates(), homeState: stax.homeState(), states: stax.STATES })));
api.post('/tax/rates', can('settings', true), wrap((req, res) => { const r = stax.saveRate(req.body || {}); audit(req, 'create', 'tax_rate', r.id, `${r.name} ${r.rate}%`); ok(res, r); }));
api.put('/tax/rates/:id', can('settings', true), wrap((req, res) => { const r = stax.saveRate({ ...req.body, id: id(req) }); audit(req, 'update', 'tax_rate', r.id, `${r.name} ${r.rate}%`); ok(res, r); }));
api.delete('/tax/rates/:id', can('settings', true), wrap((req, res) => { stax.deleteRate(id(req)); audit(req, 'delete', 'tax_rate', id(req)); ok(res, {}); }));
api.post('/tax/rates/state-base', can('settings', true), wrap((req, res) => { const r = stax.addStateBaseRates(); audit(req, 'create', 'tax_rate', null, `${r.added} state base rates`); ok(res, r); }));
api.put('/tax/home-state', can('settings', true), wrap((req, res) => { const h = stax.setHomeState(req.body?.state); audit(req, 'update', 'settings', null, `sales tax home state ${h}`); ok(res, { homeState: h }); }));
api.put('/tax/nexus/threshold', can('settings', true), wrap((req, res) => { stax.saveThreshold(req.body?.state, req.body || {}); audit(req, 'update', 'settings', null, `nexus limit ${req.body?.state}`); ok(res, stax.nexusStatus()); }));
api.get('/reports/tax-jurisdiction', can('reports'), wrap((req, res) => { const [f, t] = range(req); ok(res, stax.jurisdictionReport(f, t)); }));
api.get('/reports/tax-nexus', can('reports'), wrap((req, res) => ok(res, stax.nexusStatus(req.query.asof && isDate(req.query.asof) ? req.query.asof : today()))));
api.get('/reports/tax', can('reports'), wrap((req, res) => { const [f, t] = range(req); ok(res, rep.taxSummary(f, t)); }));
api.get('/reports/inventory', can('reports'), wrap((_req, res) => ok(res, rep.inventoryValuation())));
// Assistente com lista de tarefas por área: o que o sistema confere sozinho, o que ele faz ao marcar e o que pede confirmação.
const assistantWrite = (req, res, area) => can(assistant.AREA_MODULE[area] || 'accounting', true)(req, res, (e) => { if (e) throw e; });
api.get('/assistant', can('reports'), wrap((req, res) => ok(res, assistant.checklist(req.query.period || today().slice(0, 7), req.query.area || null))));
api.post('/assistant/run', wrap(async (req, res) => {
  const b = req.body || {};
  const area = assistant.checklist(b.period || today().slice(0, 7)).items.find((i) => i.key === b.key)?.area;
  if (!area) throw new HttpError(404, 'Task not found');
  assistantWrite(req, res, area);
  const r = await assistant.runTask(b.period || today().slice(0, 7), b.key, { confirm: b.confirm === true }, req.user);
  if (!r.needsConfirm) audit(req, 'assistant', b.key, null, b.period || '');
  ok(res, r);
}));
api.post('/assistant/tick', wrap((req, res) => {
  const b = req.body || {};
  const area = assistant.checklist(b.period || today().slice(0, 7)).items.find((i) => i.key === b.key)?.area;
  if (!area) throw new HttpError(404, 'Task not found');
  assistantWrite(req, res, area);
  ok(res, assistant.tick(b.period || today().slice(0, 7), b.key, !!b.done, req.user));
}));
// Pacote do contador: um ZIP com balancete, balanço, resultado (competência e caixa), razão, plano de contas e arquivos para QuickBooks/Xero.
// O contador convidado (só leitura) também baixa. Fica registrado na auditoria.
api.get('/accountant/checks', can('reports'), requireFeature('reports_full'), wrap((req, res) => { const [f, t] = range(req); ok(res, accPack.checks(f, t)); }));
api.get('/accountant/pack.zip', can('reports'), requireFeature('reports_full'), wrap((req, res) => {
  const [f, t] = range(req);
  const out = accPack.buildPack(f, t);
  audit(req, 'export', 'accountant_pack', null, `${f} – ${t}`);
  res.setHeader('Content-Type', 'application/zip'); res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`); res.setHeader('Cache-Control', 'no-store');
  res.end(out.buffer);
}));

// backup completo em JSON (somente proprietário)
api.get('/export', can('users'), wrap((_req, res) => {
  res.setHeader('Content-Disposition', `attachment; filename="fluxo-backup-${today()}.json"`);
  ok(res, auto.exportAll({ forDownload: true }));
}));

/* ------------------------------ busca global (a lupa) ------------------------------ */
api.get('/search', wrap((req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 60);
  if (q.length < 2) return ok(res, []);
  const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`, perms = new Set(effectivePerms(req.user).read), out = [];
  const add = (type, rows, map) => rows.forEach((r) => out.push({ type, ...map(r) }));
  const lookup = (sql, n = 5) => all(`${sql} LIMIT ${n}`, ...Array(sql.split('?').length - 1).fill(like));
  if (perms.has('sales')) {
    add('contact', lookup(`SELECT id, kind, name, email FROM contacts WHERE active=1 AND (name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\')`), (c) => ({ id: c.id, title: c.name, subtitle: c.email || '', link: c.kind === 'vendor' ? '/vendors' : '/customers', kind: c.kind }));
    add('invoice', lookup(`SELECT d.id, d.type, d.number, d.total, d.status, c.name FROM docs d JOIN contacts c ON c.id=d.contact_id WHERE d.type IN ('invoice','estimate','credit') AND (d.number LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\') ORDER BY d.id DESC`, 8), (d) => ({ id: d.id, title: d.number, subtitle: d.name, link: `/document/${d.id}`, doc: d.type, amount: d.total, status: d.status }));
  }
  if (perms.has('purchases')) {
    const types = hasFeature('bills') ? "'bill'" : "''";
    add('bill', lookup(`SELECT d.id, d.type, d.number, d.total, d.status, c.name FROM docs d JOIN contacts c ON c.id=d.contact_id WHERE d.type IN (${types}${hasFeature('purchase_orders') ? ",'po'" : ''}) AND (d.number LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\') ORDER BY d.id DESC`, 5), (d) => ({ id: d.id, title: d.number, subtitle: d.name, link: `/document/${d.id}`, doc: d.type, amount: d.total, status: d.status }));
    add('expense', lookup(`SELECT e.id, e.date, e.amount, e.description, c.name FROM expenses e LEFT JOIN contacts c ON c.id=e.contact_id WHERE e.description LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\' OR e.ref LIKE ? ESCAPE '\\' ORDER BY e.date DESC`), (e) => ({ id: e.id, title: e.description || e.name || '', subtitle: e.name || '', link: '/expenses', amount: e.amount, date: e.date }));
  }
  if (perms.has('inventory')) add('item', lookup(`SELECT id, name, sku, kind FROM items WHERE active=1 AND (name LIKE ? ESCAPE '\\' OR sku LIKE ? ESCAPE '\\')`), (i) => ({ id: i.id, title: i.name, subtitle: i.sku || '', link: '/products' }));
  if (perms.has('projects') && hasFeature('time_tracking')) add('project', lookup(`SELECT id, name FROM projects WHERE name LIKE ? ESCAPE '\\'`), (p) => ({ id: p.id, title: p.name, subtitle: '', link: '/projects' }));
  if (perms.has('accounting')) add('account', lookup(`SELECT id, code, name FROM accounts WHERE active=1 AND (name LIKE ? ESCAPE '\\' OR code LIKE ? ESCAPE '\\')`), (a) => ({ id: a.id, title: `${a.code} ${a.name}`, subtitle: '', link: '/accounting' }));
  if (perms.has('payroll') && hasFeature('payroll')) add('employee', lookup(`SELECT id, name, position FROM employees WHERE name LIKE ? ESCAPE '\\' OR position LIKE ? ESCAPE '\\'`), (e) => ({ id: e.id, title: e.name, subtitle: e.position || '', link: '/payroll' }));
  ok(res, out.slice(0, 30));
}));

/* ---------------------- lembretes e automações (todos os planos) ---------------------- */
api.get('/reminders', can('settings'), wrap((_req, res) => ok(res, auto.listReminders())));
api.post('/reminders', can('settings'), wrap((req, res) => { const rid = auto.createReminder(req.body || {}); audit(req, 'create', 'reminder', rid, String(req.body.title).slice(0, 80)); ok(res, { id: rid }); }));
api.post('/reminders/:id/done', can('settings'), wrap((req, res) => ok(res, auto.completeReminder(id(req)))));
api.post('/reminders/:id/snooze', can('settings'), wrap((req, res) => ok(res, auto.snoozeReminder(id(req), req.body?.days))));
api.delete('/reminders/:id', can('settings'), wrap((req, res) => ok(res, auto.deleteReminder(id(req)))));
api.get('/automations', can('settings'), wrap((_req, res) => ok(res, auto.getAutomations())));
api.put('/automations', can('settings', true), wrap((req, res) => { const r = auto.setAutomations(req.body || {}); audit(req, 'update', 'automations'); ok(res, r); }));



/* ---------------------------- Importar de foto (IA) ---------------------------- */
// A IA lê uma foto/print e devolve os campos do contato (cliente/fornecedor); a pessoa confere antes de salvar (nada é salvo aqui, a imagem nunca é gravada).
// Plano Essentials 100/mês · Plus 250 · Advanced 500 · Business 1.500 · Enterprise 5.000 (Free e Starter não incluem); empresa nova +100 nos primeiros 30 dias.
// Depois do limite o dono aprova um teto mensal e cada leitura extra (US$ 0,10) vira uma linha na próxima fatura do Stripe da empresa.
const photoPool = sqlitePoolFrom({ all, run });
const photoBilling = async () => ({ stripe_customer_id: getSetting('stripe_customer_id', ''), stripe_subscription_id: getSetting('stripe_subscription_id', '') });
api.use('/photo-import', createPhotoImportRouter({
  pool: photoPool, requireAuth,
  requireAdmin: (req, res, next) => (req.user?.role === 'owner' ? blockInPreview(req, res, next) : next(new HttpError(403, 'Only the owner can change this'))), // só muda o uso extra de foto (cobrado): na prévia, não
  requirePage: (page) => can(page, true),
  effectivePlan: async () => currentPlan(), getSubscription: photoBilling, envBilling: false,
  planLimits: { free: 0, starter: 0, essentials: 100, plus: 250, advanced: 500, business: 1500, enterprise: 5000 },
  kindsOpts: { contactTypes: ['customer', 'vendor', 'both'], leadSources: ['other'], disableKinds: ['leads', 'expense'], clientsPage: 'sales' },
  accountCreatedAt: async () => get('SELECT MIN(created_at) c FROM users')?.c,
  adminSql: "SELECT email FROM users WHERE role = 'owner' AND active = 1 AND email IS NOT NULL",
  isAdmin: (u) => u?.role === 'owner',
  appName: 'Fluxo', sendNotice: async (to, subject, text) => { await mailer.sendMail({ to, subject, text }); },
}));

api.use((req, _res, next) => next(new HttpError(404, 'Route not found')));
// A troca do código de 6 dígitos por uma chave vem ANTES da API: ela é justamente quem DÁ a chave,
// então não pode estar atrás do middleware que exige chave.
app.use('/api/v1/pair', createPairRouter());
app.use('/api/v1', createV1Router());
app.use('/api', api);

/* ---------------------------- frontend estático --------------------------- */
const dist = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'client', 'dist');
if (fs.existsSync(dist)) {
  app.use(express.static(dist));
  app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.join(dist, 'index.html')));
}

app.use((err, _req, res, _next) => {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, ...(err.extra || {}) });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'File too large' });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid request' });
  if (String(err.message).includes('FOREIGN KEY')) return res.status(409).json({ error: 'This record is in use and cannot be deleted. Deactivate it instead.' });
  if (String(err.message).includes('UNIQUE')) return res.status(409).json({ error: 'Duplicate record' });
  console.error(err);
  res.status(500).json({ error: 'Internal server error' });
});

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  // um erro inesperado numa tarefa em segundo plano não pode derrubar o servidor de todos os clientes
  process.on('unhandledRejection', (e) => console.error('unhandledRejection', e));
  process.on('uncaughtException', (e) => console.error('uncaughtException', e));
  const port = Number(process.env.PORT || 4000);
  try { bootstrapOwner(); } catch (e) { console.error('bootstrap owner failed:', e.message); } // banco já aberto; antes de aceitar conexões
  try { const n = taxid.sealLegacyTaxIds(); if (n) console.log(`SSN/EIN: ${n} registro(s) antigo(s) em texto puro foram cifrados`); } catch (e) { console.error('SSN/EIN: não foi possível cifrar registros antigos:', e.message); }
  app.listen(port, () => console.log(`Fluxo rodando em http://localhost:${port}`));

  // TUDO o que é periódico fica atrás de UMA trava de instância (singleton.js). Com dois processos,
  // cada tarefa abaixo acontecia em dobro: fatura recorrente duplicada para o cliente, e-mail de
  // depósito duplicado, backup duplicado e sincronização de banco duplicada (que a Plaid cobra do
  // dono). O servidor continua atendendo requisição normalmente mesmo sem a trava.
  const trava = soUmaInstancia(path.join(dataDir, 'tarefas.lock'));
  if (!trava.dono) {
    console.log(`tarefas periódicas DESLIGADAS neste processo: ${trava.motivo}. O app atende requisições normalmente.`);
  } else {
    const tick = () => { const job = () => { try { const made = hasFeature('recurring') ? acc.runRecurring() : []; for (const d of made) gbill.syncInvoice(d.id); gbill.syncAll(); const n = made.length; if (n) console.log(`${n} fatura(s) recorrente(s) geradas`); auto.generate(); auto.dailyBackup(); if (hasFeature('payroll')) sendDepositEmails().catch((e) => console.error('deposit emails', e.message)); } catch (e) { console.error(e); } }; return multi() ? tenants.eachTenant(job) : job(); };
    tick(); setInterval(tick, 60 * 60 * 1000).unref();
    // vigia das tabelas do IRS/SSA: out–jan, uma vez por dia (só avisa; nunca muda número de imposto)
    const watch = () => taxWatcher.scheduledCheck().catch((e) => console.error('tax watcher', e.message));
    setTimeout(watch, 3 * 60 * 1000).unref(); setInterval(watch, 6 * 60 * 60 * 1000).unref();
    const bankTick = () => { const job = () => (get('SELECT 1 FROM plaid_items LIMIT 1') ? plaidSvc.syncAll().catch((e) => console.error('bank sync', e.message)) : undefined); return multi() ? tenants.eachTenant(job) : job(); };
    setInterval(bankTick, 60 * 60 * 1000).unref();
    if (backup.dailyEnabled()) { // backup diário de todos os bancos (.zip em FLUXO_BACKUP_DIR/_platform, guarda os 7 mais novos)
      const daily = () => { try { const r = backup.runIfDue(); if (r) console.log(`backup: ${path.basename(r.file)} (${r.bytes} bytes)`); } catch (e) { console.error('backup failed:', e.message); } };
      setTimeout(daily, 2 * 60 * 1000).unref(); setInterval(daily, 60 * 60 * 1000).unref();
    }
    if (multi()) { // contas Free paradas há 12 meses: aviso por e-mail, 30 dias de prazo e só então a exclusão (precisa de FLUXO_CLEANUP=1; ver README)
      const daily = () => cleanup.runDaily().catch((e) => console.error('cleanup', e.message));
      setTimeout(daily, 5 * 60 * 1000).unref(); setInterval(daily, 6 * 60 * 60 * 1000).unref();
    }
    // Fila de retentativa de e-mail (mailer.js): de 5 em 5 minutos, por empresa.
    const mailTick = () => { const job = () => mailer.processMailQueue().then((r) => { if (r && (r.enviados || r.desistiu)) console.log(`mail: fila ${r.enviados} enviado(s), ${r.desistiu} desistido(s)`); }).catch((e) => console.error('mail queue', e.message)); return multi() ? tenants.eachTenant(job) : job(); };
    setTimeout(mailTick, 2 * 60 * 1000).unref(); setInterval(mailTick, 5 * 60 * 1000).unref();

    // Aviso de banco parado (plaid.js), uma vez por dia por empresa, para o e-mail do dono da conta.
    const bancoTick = () => {
      const job = async () => {
        const dono = get("SELECT email FROM users WHERE role='owner' AND active=1 AND email<>'' ORDER BY id LIMIT 1")?.email
          || String(process.env.OWNER_EMAILS || '').split(',')[0].trim();
        if (dono) await plaidSvc.avisarBancosParados({ para: dono }).catch((e) => console.error('bank alert', e.message));
      };
      return multi() ? tenants.eachTenant(job) : job();
    };
    setTimeout(bancoTick, 7 * 60 * 1000).unref(); setInterval(bancoTick, 6 * 60 * 60 * 1000).unref();

    startPhotoBilling({ pool: photoPool, getSubscription: photoBilling, envBilling: false, eachTenant: multi() ? tenants.eachTenant : undefined });
  }

  if (!mailer.mailConfigured()) {
    console.error('AVISO: nenhum provedor de e-mail configurado (SMTP_HOST ou RESEND_API_KEY). Nenhum aviso sai deste servidor: nem redefinir senha, nem banco parado, nem convite de contador.');
  }
}
