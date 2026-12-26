// Integrações: chaves de API e webhooks (para o dono) e a API pública /api/v1 (para outros sistemas).
// Chave: flx_live_<empresa>.<segredo> (a empresa vem na chave porque cada empresa tem o seu arquivo). Só o SHA-256 fica no banco;
// a chave inteira aparece uma única vez, na criação. Valores em centavos. Chave "read" só lê; "write" também grava.
// Gravações aceitam "externalId": reenviar o mesmo externalId nunca duplica (responde 200 com o registro que já existe).
import crypto from 'node:crypto';
import express from 'express';
import { all, get, run, insert } from './db.js';
import * as acc from './accounting.js';
import * as tenants from './tenants.js';
import { hasFeature, currentPlan, limitFor } from './plans.js';
import { appUrl } from './mailer.js';
import { assertSafeUrl, deliver, EVENTS, emit } from './events.js';
import { requireFresh } from './twofa.js';
import { rateLimitLogin } from './auth.js';
import { recordTrustEntry, voidTrustEntry, trustSummary, templateApplied } from './agencyTemplate.js';

const { HttpError, today, isDate } = acc;
const bad = (m) => new HttpError(400, m);
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const PREFIX = 'flx_live_';

/* ----------------------------- administração (dono) ----------------------------- */
export function registerIntegrationAdmin(api, { wrap, ok, can, requireFeature, audit, id }) {
  const feat = requireFeature('api');
  api.get('/integrations/keys', can('settings'), feat, wrap((_req, res) => ok(res, { keys: all('SELECT id,name,prefix,scope,last_used_at,created_at FROM api_keys WHERE revoked=0 ORDER BY created_at DESC, rowid DESC') })));
  api.post('/integrations/keys', can('settings', true), requireFresh, feat, wrap((req, res) => {
    const name = String(req.body?.name || '').trim().slice(0, 80);
    const scope = req.body?.scope === 'read' ? 'read' : 'write';
    if (!name) throw bad('Give the key a name (for example: Website form)');
    if (get('SELECT COUNT(*) AS n FROM api_keys WHERE revoked=0').n >= 10) throw new HttpError(409, 'Limit of 10 keys. Revoke one first');
    const slug = tenants.multiEnabled() ? tenants.currentSlug() : '';
    const key = `${PREFIX}${slug}.${crypto.randomBytes(32).toString('base64url')}`;
    const kid = crypto.randomUUID();
    run('INSERT INTO api_keys(id,name,prefix,key_hash,scope) VALUES(?,?,?,?,?)', kid, name, key.slice(0, 18), sha256(key), scope);
    audit(req, 'create', 'api_key', null, name);
    ok(res, { id: kid, key, prefix: key.slice(0, 18), scope, note: 'Save this key now: it will not be shown again.' });
  }));
  api.delete('/integrations/keys/:id', can('settings', true), requireFresh, feat, wrap((req, res) => { run('UPDATE api_keys SET revoked=1 WHERE id=?', req.params.id); audit(req, 'revoke', 'api_key'); ok(res, {}); }));
  // Código de 6 dígitos para ligar um CRM sem copiar chave na mão (o CRM troca em POST /api/v1/pair).
  api.post('/integrations/pair-code', can('settings', true), requireFresh, feat, wrap((req, res) => {
    const out = createPairCode(req.user.id, req.body?.label);
    audit(req, 'create', 'pair_code', null, out.expiresAt);
    ok(res, out);
  }));

  api.get('/integrations/webhooks', can('settings'), feat, wrap((_req, res) => ok(res, {
    webhooks: all('SELECT id,url,events,active,failures,last_status,last_at,created_at FROM webhooks ORDER BY created_at DESC, rowid DESC').map((w) => ({ ...w, events: JSON.parse(w.events || '[]'), active: w.active === 1 })), events: EVENTS })));
  api.post('/integrations/webhooks', can('settings', true), feat, wrap(async (req, res) => {
    const url = String(req.body?.url || '').trim().slice(0, 500);
    try { await assertSafeUrl(url); } catch (e) { throw bad(e.message); }
    const events = Array.isArray(req.body?.events) && req.body.events.length ? req.body.events.map(String) : ['*'];
    if (events.some((e) => e !== '*' && !EVENTS.includes(e))) throw bad('Unknown event');
    if (get('SELECT COUNT(*) AS n FROM webhooks').n >= 10) throw new HttpError(409, 'Limit of 10 webhooks');
    const wid = crypto.randomUUID();
    const secret = `whsec_${crypto.randomBytes(24).toString('base64url')}`;
    run('INSERT INTO webhooks(id,url,secret,events) VALUES(?,?,?,?)', wid, url, secret, JSON.stringify(events));
    audit(req, 'create', 'webhook', null, url);
    ok(res, { id: wid, secret, note: 'Save the secret now: it will not be shown again. Use it to check the X-Fluxo-Signature header.' });
  }));
  api.post('/integrations/webhooks/:id/test', can('settings', true), feat, wrap(async (req, res) => {
    const hook = get('SELECT * FROM webhooks WHERE id=?', req.params.id);
    if (!hook) throw new HttpError(404, 'Webhook not found');
    ok(res, await deliver(hook, 'webhook.test', { message: 'Test event from Fluxo' }));
  }));
  api.delete('/integrations/webhooks/:id', can('settings', true), feat, wrap((req, res) => { run('DELETE FROM webhooks WHERE id=?', req.params.id); ok(res, {}); }));
}

/* --------------------- pareamento por código de 6 dígitos (CRM) --------------------- */
// O dono gera um código em Integrações e digita no CRM junto com o e-mail. O CRM troca o código por
// uma chave de escrita — ninguém copia e cola chave de API na mão (e chave colada à mão acaba em
// print de tela, em conversa de WhatsApp e no histórico do terminal).
//
// Mesmo desenho do Rex (routes/pair.js), pelos mesmos motivos: 6 dígitos sozinhos seriam
// adivinháveis entre todas as contas, então o código só vale JUNTO COM O E-MAIL do dono; vale 10
// minutos; serve UMA vez; e 5 erros o queimam.
const PAIR_TTL_MIN = 10;
const PAIR_MAX_WRONG = 5;
const hashPair = (userId, code) => sha256(`pair:${userId}:${code}`);
const nomeLimpo = (v) => String(v || '').replace(/[^\p{L}\p{N} ._-]/gu, '').trim().slice(0, 40);

/** Gera o código para o dono logado. Chamado pela rota autenticada de Integrações. */
export function createPairCode(userId, label) {
  if (get("SELECT COUNT(*) AS n FROM pair_codes WHERE user_id=? AND created_at > datetime('now','-1 hour')", userId).n >= 10) {
    throw new HttpError(429, 'You generated too many codes. Wait a few minutes and try again.');
  }
  run('DELETE FROM pair_codes WHERE user_id=? AND used_at IS NULL', userId); // um código por vez
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  const expires = new Date(Date.now() + PAIR_TTL_MIN * 60_000).toISOString();
  run('INSERT INTO pair_codes(id,user_id,code_hash,label,expires_at) VALUES(?,?,?,?,?)', crypto.randomUUID(), userId, hashPair(userId, code), nomeLimpo(label), expires);
  return { code, expiresAt: expires, minutes: PAIR_TTL_MIN };
}

/**
 * Router da troca pública: POST /api/v1/pair { email, code, name? } -> { key, ... }.
 * Montado ANTES do router da API, porque este NÃO exige chave (é justamente o que dá a chave).
 * Num Fluxo multiempresa, o e-mail é o que diz de qual empresa é o código (tenants.slugForEmail).
 */
export function createPairRouter() {
  const r = express.Router();
  r.post('/', async (req, res, next) => {
    const recusa = () => res.status(400).json({ error: 'Invalid or expired code. Generate a new one in Fluxo (Integrations) and try again.' });
    try {
      // Limitador de tentativas, no mesmo molde do login (auth.js): por IP + e-mail e também só por
      // IP. Sem isto, 6 dígitos e 5 erros por código ainda deixariam alguém pedir código atrás de
      // código e ir chutando — o teto por código não é teto por atacante.
      try {
        rateLimitLogin(`pair|${req.ip}|${String(req.body?.email || '').trim().toLowerCase()}`);
        rateLimitLogin(`pair-ip|${req.ip}`);
      } catch (e) { return res.status(429).json({ error: e.message }); }
      const email = String(req.body?.email || '').trim().toLowerCase().slice(0, 254);
      const code = String(req.body?.code || '').replace(/\s/g, '');
      if (!email || !/^\d{6}$/.test(code)) return recusa();

      const slug = tenants.multiEnabled() ? tenants.slugForEmail(email) : '';
      if (tenants.multiEnabled()) {
        if (!slug || !tenants.tenantExists(slug)) return recusa();
        if (tenants.isSuspended(slug)) return res.status(403).json({ error: 'This account is suspended' });
      }
      const dentro = () => {
        const u = get('SELECT id FROM users WHERE lower(email)=?', email);
        if (!u) return recusa();
        const row = get("SELECT * FROM pair_codes WHERE user_id=? AND used_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 1", u.id, new Date().toISOString());
        if (!row || row.attempts >= PAIR_MAX_WRONG) return recusa();
        const a = Buffer.from(hashPair(u.id, code));
        const b = Buffer.from(row.code_hash);
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
          run('UPDATE pair_codes SET attempts = attempts + 1 WHERE id=?', row.id);
          return recusa();
        }
        if (!hasFeature('api')) return res.status(402).json({ error: 'The API is part of the Advanced plan and up', feature: 'api', required: 'advanced' });
        if (get('SELECT COUNT(*) AS n FROM api_keys WHERE revoked=0').n >= 10) return res.status(409).json({ error: 'This account already has 10 keys. Revoke one in Integrations and generate a new code.' });
        // uso único mesmo com dois pedidos ao mesmo tempo: quem perder a corrida vê "inválido"
        const usou = run('UPDATE pair_codes SET used_at=? WHERE id=? AND used_at IS NULL', new Date().toISOString(), row.id);
        if (!usou.changes) return recusa();
        const key = `${PREFIX}${slug}.${crypto.randomBytes(32).toString('base64url')}`;
        const name = nomeLimpo(req.body?.name) || row.label || 'CRM';
        run('INSERT INTO api_keys(id,name,prefix,key_hash,scope) VALUES(?,?,?,?,?)', crypto.randomUUID(), name, key.slice(0, 18), sha256(key), 'write');
        return res.json({ key, prefix: key.slice(0, 18), name, appUrl: appUrl(), product: 'fluxo' });
      };
      return tenants.multiEnabled() ? tenants.inTenant(slug, dentro) : dentro();
    } catch (e) { return next(e); }
  });
  return r;
}

/* ----------------------------------- API pública ----------------------------------- */
const hits = new Map(); // limite simples por chave: 600 pedidos por minuto
function throttle(keyId) {
  const now = Date.now();
  const rec = (hits.get(keyId) || []).filter((t) => now - t < 60_000);
  if (rec.length >= 600) throw new HttpError(429, 'Too many requests');
  rec.push(now); hits.set(keyId, rec);
  if (hits.size > 5000) for (const [k, v] of hits) if (v.every((t) => now - t >= 60_000)) hits.delete(k);
}

const ext = (v) => (v === undefined || v === null || v === '' ? null : String(v).slice(0, 100));
const docOut = (d) => ({ id: d.id, number: d.number, type: d.type, customerId: d.contact_id, customerName: d.contact_name, issueDate: d.issue_date, dueDate: d.due_date, status: d.status, subtotalCents: d.subtotal, taxCents: d.tax, totalCents: d.total, paidCents: d.paid, balanceCents: d.balance, externalId: d.external_id || null });
const contactOut = (c) => ({ id: c.id, name: c.name, email: c.email, phone: c.phone, address: c.address, kind: c.kind, externalId: c.external_id || null });

export function createV1Router() {
  const r = express.Router();
  const wrap = (fn) => (req, res, next) => { try { Promise.resolve(fn(req, res)).catch(next); } catch (e) { next(e); } };

  // 1) quem é? acha a empresa pela chave e roda o resto dentro do banco dela
  r.use((req, res, next) => {
    const header = req.headers.authorization || '';
    const key = header.startsWith(`Bearer ${PREFIX}`) ? header.slice(7) : '';
    if (!key) return next(new HttpError(401, 'API key required (Authorization: Bearer flx_live_...)'));
    const slug = key.slice(PREFIX.length).split('.')[0];
    const run_ = () => {
      const k = get('SELECT * FROM api_keys WHERE key_hash=? AND revoked=0', sha256(key));
      if (!k) return next(new HttpError(401, 'Invalid or revoked API key'));
      try {
        throttle(k.id);
        if (!hasFeature('api')) throw new HttpError(402, 'The API is part of the Advanced plan and up', { feature: 'api', required: 'advanced' });
        if (k.scope === 'read' && req.method !== 'GET') throw new HttpError(403, 'This key is read-only');
      } catch (e) { return next(e); }
      run('UPDATE api_keys SET last_used_at=CURRENT_TIMESTAMP WHERE id=?', k.id);
      next();
    };
    if (tenants.multiEnabled()) {
      if (!tenants.tenantExists(slug)) return next(new HttpError(401, 'Invalid or revoked API key'));
      if (tenants.isSuspended(slug)) return next(new HttpError(403, 'This account is suspended'));
      return tenants.inTenant(slug, run_);
    }
    if (slug) return next(new HttpError(401, 'Invalid or revoked API key'));
    run_();
  });

  const cust = (v) => {
    if (v.customerId) { const c = get('SELECT id FROM contacts WHERE id=?', Number(v.customerId)); if (c) return c.id; }
    if (v.customerExternalId) { const c = get('SELECT id FROM contacts WHERE external_id=?', String(v.customerExternalId)); if (c) return c.id; }
    throw bad('Unknown customer (send customerId or customerExternalId)');
  };

  // Quem sou eu: o CRM usa ao ligar a conexão (plano, endereço do site e banco) para sugerir o endereço
  // certo e não deixar o cliente sem banco.
  r.get('/me', wrap((_req, res) => {
    const max = limitFor('bank_connections');
    const plan = currentPlan();
    res.json({
      product: 'fluxo', plan, planName: plan.charAt(0).toUpperCase() + plan.slice(1), appUrl: appUrl(),
      features: { api: hasFeature('api'), online_payments: hasFeature('online_payments'), trust: templateApplied() },
      bank: { allowed: hasFeature('bank_feeds') && (max === null || max > 0), max, connected: get('SELECT COUNT(*) AS n FROM plaid_items').n },
    });
  }));

  r.get('/customers', wrap((req, res) => res.json({ customers: all("SELECT * FROM contacts WHERE active=1 AND kind IN ('customer','both') ORDER BY name LIMIT 1000").map(contactOut) })));
  r.post('/customers', wrap((req, res) => {
    const b = req.body || {};
    const name = String(b.name || '').trim();
    if (!name) throw bad('name is required');
    const externalId = ext(b.externalId);
    if (externalId) { const ex = get('SELECT * FROM contacts WHERE external_id=?', externalId); if (ex) return res.status(200).json({ customer: contactOut(ex), duplicate: true }); }
    const cid = insert("INSERT INTO contacts(kind,name,email,phone,address,external_id) VALUES('customer',?,?,?,?,?)", name, String(b.email || '').slice(0, 200), String(b.phone || '').slice(0, 60), String(b.address || '').slice(0, 300), externalId);
    const c = get('SELECT * FROM contacts WHERE id=?', cid);
    emit('customer.created', { id: c.id, name: c.name, externalId });
    res.status(201).json({ customer: contactOut(c) });
  }));

  r.get('/invoices', wrap((req, res) => {
    const rows = all("SELECT id FROM docs WHERE type='invoice' ORDER BY id DESC LIMIT ?", Math.min(Math.max(Number(req.query.limit) || 100, 1), 500));
    res.json({ invoices: rows.map((x) => docOut(acc.loadDoc(x.id))) });
  }));
  r.get('/invoices/:id', wrap((req, res) => {
    const d = acc.loadDoc(Number(req.params.id));
    if (!d || d.type !== 'invoice') throw new HttpError(404, 'Invoice not found');
    res.json({ invoice: { ...docOut(d), lines: d.lines.map((l) => ({ description: l.description, qty: l.qty, unitPriceCents: l.unit_price, amountCents: l.amount })) } });
  }));
  r.post('/invoices', wrap((req, res) => {
    const b = req.body || {};
    const externalId = ext(b.externalId);
    if (externalId) { const ex = get("SELECT id FROM docs WHERE external_id=? AND type='invoice'", externalId); if (ex) return res.status(200).json({ invoice: docOut(acc.loadDoc(ex.id)), duplicate: true }); }
    const issue = b.issueDate || today();
    if (!isDate(issue)) throw bad('issueDate must be YYYY-MM-DD');
    const lines = (Array.isArray(b.lines) ? b.lines : []).map((l) => ({ description: String(l.description || ''), qty: Number(l.qty ?? 1), unit_price: Math.round(Number(l.unitPriceCents)), tax_rate: Number(l.taxRate || 0) }));
    if (lines.some((l) => !Number.isFinite(l.unit_price) || !Number.isFinite(l.qty))) throw bad('Each line needs qty and unitPriceCents');
    const doc = acc.saveDoc({ type: 'invoice', contact_id: cust(b), issue_date: issue, due_date: b.dueDate || issue, notes: String(b.notes || '').slice(0, 1000), post: b.post !== false, lines }, null);
    if (externalId) run('UPDATE docs SET external_id=? WHERE id=?', externalId, doc.id);
    res.status(201).json({ invoice: docOut(acc.loadDoc(doc.id)) });
  }));
  // Registrar pagamento é IDEMPOTENTE: o CRM reenvia sempre que a resposta se perde no caminho, e a
  // retentativa não pode dar erro nem baixar duas vezes. Como se reconhece um reenvio:
  //  - `externalId`: única na empresa. A mesma chave em OUTRA fatura é engano de quem chama: 409.
  //  - só `reference`: é texto livre ("Zelle", "Check 1001") e se repete entre faturas e parcelas. Só
  //    vale como reenvio na MESMA fatura, com o mesmo valor e a mesma data. (Até 25/12/2026 valia
  //    sozinha: o segundo cliente que pagasse por "Zelle" recebia "duplicate" e o pagamento sumia.)
  //  - reenvio que virou o dia: se o valor já não cabe no saldo e existe um pagamento igual nessa
  //    fatura, é o mesmo. Se ainda cabe, é outra parcela; quem quer certeza manda externalId.
  // Tudo aqui é síncrono: entre conferir e gravar não entra outro pedido.
  r.post('/invoices/:id/payments', wrap((req, res) => {
    const b = req.body || {};
    const docId = Number(req.params.id);
    const externalId = ext(b.externalId), ref = String(b.reference || '').slice(0, 100);
    const amount = Math.round(Number(b.amountCents)), date = b.date || today();
    const repetido = () => res.status(200).json({ invoice: docOut(acc.loadDoc(docId)), duplicate: true });
    if (externalId) {
      const ja = get('SELECT doc_id FROM payments WHERE external_id=?', externalId);
      if (ja && ja.doc_id !== docId) throw new HttpError(409, 'This externalId was already used for a payment on another invoice');
      if (ja) return repetido();
    } else if (ref) {
      const iguais = all('SELECT date FROM payments WHERE doc_id=? AND ref=? AND amount=?', docId, ref, amount);
      if (iguais.some((p) => p.date === date)) return repetido();
      const d = iguais.length ? acc.loadDoc(docId) : null;
      if (d && amount > d.balance) return repetido();
    }
    const accountId = b.accountId ? Number(b.accountId) : get("SELECT id FROM accounts WHERE subtype='bank' AND active=1 ORDER BY code LIMIT 1")?.id;
    const d = acc.addPayment(docId, { date, amount, account_id: accountId, method: String(b.method || 'api').slice(0, 30), ref, external_id: externalId }, null);
    return res.status(201).json({ invoice: docOut(d) });
  }));

  // Custódia (agência de seguros): o sistema da agência manda o prêmio recebido, o repasse à seguradora e a comissão retida.
  // Exige o modelo "agência de seguros" ligado no Fluxo (Contabilidade → Plano de contas).
  r.get('/trust/summary', wrap((_req, res) => res.json(trustSummary())));
  r.post('/trust-entries', wrap((req, res) => {
    const out = recordTrustEntry(req.body || {});
    res.status(out.duplicate ? 200 : 201).json(out);
  }));
  r.post('/trust-entries/:externalId/void', wrap((req, res) => {
    const out = voidTrustEntry(req.params.externalId, req.body?.date);
    res.status(out.duplicate ? 200 : 201).json(out);
  }));

  r.use((_req, _res, next) => next(new HttpError(404, 'Unknown endpoint')));
  return r;
}
