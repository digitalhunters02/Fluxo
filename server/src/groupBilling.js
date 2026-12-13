// Cobrança entre empresas do mesmo grupo. Quando a empresa A emite uma fatura para a empresa B do mesmo grupo
// (cada empresa do grupo aparece como contato nas outras), o Fluxo lança sozinho a conta a pagar em B, com o mesmo valor e as mesmas datas.
// - Receita e despesa entre as empresas vão para contas com "Intercompany" no nome, que o relatório consolidado do grupo tira da soma.
// - Cada lado continua com o seu banco: quando B paga, A vê na fatura que B pagou e registra o recebimento quando o dinheiro cair
//   (pelo banco ou à mão). Assim o mesmo dinheiro nunca entra duas vezes.
// - Editar ou anular a fatura acerta a conta a pagar de B, enquanto B ainda não pagou nada.
import { all, get, run, insert, getSetting } from './db.js';
import * as acc from './accounting.js';
import * as tenants from './tenants.js';

const L = (m) => m[getSetting('lang', 'en')] || m.en;
const TAX_LINE = { en: 'Sales tax', pt: 'Imposto sobre vendas', es: 'Impuesto sobre ventas' };
const BILL_NOTE = { en: 'Invoice {0} from {1} (group company)', pt: 'Fatura {0} de {1} (empresa do grupo)', es: 'Factura {0} de {1} (empresa del grupo)' };

export const enabled = () => tenants.multiEnabled();
const parseRef = (r) => { if (!r) return null; const i = String(r).lastIndexOf(':'); return i > 0 ? { slug: r.slice(0, i), id: Number(r.slice(i + 1)) } : null; };
const sameGroup = (a, b) => { const g = tenants.groupOf(a); return !!g && tenants.groupOf(b)?.id === g.id; };

export const groupAccount = (type) => acc.intercompanyAccount(type);
/** Contato que representa a empresa `slug` dentro da empresa atual (cria se faltar). */
export function contactFor(slug) {
  const c = get('SELECT id FROM contacts WHERE group_slug=?', slug);
  if (c) { run('UPDATE contacts SET active=1 WHERE id=?', c.id); return c.id; }
  return insert("INSERT INTO contacts(kind,name,group_slug) VALUES('both',?,?)", tenants.tenantName(slug), slug);
}
/** Cada empresa do grupo vira contato em todas as outras. Pode chamar quantas vezes quiser. */
export function ensureContacts(slug = tenants.currentSlug()) {
  if (!enabled() || !slug) return;
  const g = tenants.groupOf(slug);
  if (!g) return;
  const members = tenants.groupMembers(g.id).map((m) => m.slug);
  for (const m of members) tenants.inTenant(m, () => { for (const o of members) if (o !== m) contactFor(o); });
}

function setNote(docId, patch) {
  const cur = get('SELECT group_note FROM docs WHERE id=?', docId);
  if (!cur) return;
  let o = {}; try { o = cur.group_note ? JSON.parse(cur.group_note) : {}; } catch { o = {}; }
  run('UPDATE docs SET group_note=? WHERE id=?', JSON.stringify({ ...o, ...patch }), docId);
}

/** Anula (ou apaga, se for rascunho) a conta a pagar espelho. Não mexe se ela já tiver pagamento. */
function removeBill(ref) {
  if (!tenants.tenantExists(ref.slug)) return { ok: true };
  return tenants.inTenant(ref.slug, () => {
    const b = get("SELECT id, status, paid FROM docs WHERE id=? AND type='bill'", ref.id);
    if (!b || b.status === 'void') return { ok: true };
    if (b.paid > 0) return { ok: false, error: 'The bill in the group company already has payments; remove them there first' };
    try {
      if (b.status === 'draft') acc.deleteDoc(b.id); else { acc.setDocStatus(b.id, 'void'); run('UPDATE docs SET group_ref=NULL WHERE id=?', b.id); }
      return { ok: true };
    } catch (e) { return { ok: false, error: String(e.message || e).slice(0, 200) }; }
  });
}

/** Deixa a conta a pagar da empresa do grupo igual à fatura. Pode ser chamada quantas vezes for: só muda o que mudou. */
export function syncInvoice(docId) {
  const me = tenants.currentSlug();
  if (!enabled() || !me) return;
  const d = get('SELECT * FROM docs WHERE id=?', docId);
  if (!d || d.type !== 'invoice') return;
  const partner = get('SELECT group_slug FROM contacts WHERE id=?', d.contact_id)?.group_slug || null;
  const ref = parseRef(d.group_ref);
  const posted = !['draft', 'void'].includes(d.status);
  // a fatura foi anulada/voltou a rascunho, ou trocou de cliente: a conta espelho sai
  if (ref && (!posted || ref.slug !== partner)) {
    const r = removeBill(ref);
    if (!r.ok) { setNote(d.id, { error: r.error }); return; }
    run('UPDATE docs SET group_ref=NULL WHERE id=?', d.id);
    setNote(d.id, { error: null, billNumber: null });
  }
  // só cria/atualiza enquanto as duas empresas estão no mesmo grupo (sair do grupo não mexe no que já foi lançado)
  if (!posted || !partner || !tenants.tenantExists(partner) || !sameGroup(me, partner)) return;
  const doc = acc.loadDoc(d.id);
  const company = getSetting('company_name', '') || tenants.tenantName(me);
  try {
    const res = tenants.inTenant(partner, () => {
      const account_id = groupAccount('expense');
      const lines = doc.lines.map((l) => ({ description: l.description || l.item_name || '—', qty: l.qty, unit_price: l.unit_price, account_id }));
      if (doc.tax) lines.push({ description: L(TAX_LINE), qty: 1, unit_price: doc.tax, account_id });
      const notes = L(BILL_NOTE).replace('{0}', doc.number).replace('{1}', company);
      const input = { type: 'bill', contact_id: contactFor(me), issue_date: doc.issue_date, due_date: doc.due_date, notes, post: true, lines };
      const cur = ref && ref.slug === partner ? get("SELECT id, number, status, paid, total, issue_date, due_date FROM docs WHERE id=? AND type='bill'", ref.id) : null;
      if (cur && cur.status !== 'void') {
        if (cur.total === doc.total && cur.issue_date === doc.issue_date && cur.due_date === doc.due_date) return { id: cur.id, number: cur.number };
        if (cur.paid > 0) throw new acc.HttpError(400, 'The bill in the group company already has payments; change it there');
        const b = acc.saveDoc({ ...input, id: cur.id });
        return { id: b.id, number: b.number };
      }
      const b = acc.saveDoc(input);
      run('UPDATE docs SET group_ref=? WHERE id=?', `${me}:${doc.id}`, b.id);
      return { id: b.id, number: b.number };
    });
    run('UPDATE docs SET group_ref=? WHERE id=?', `${partner}:${res.id}`, d.id);
    setNote(d.id, { billNumber: res.number, error: null });
  } catch (e) {
    setNote(d.id, { error: String(e.message || e).slice(0, 200) });
  }
}

/** Passada de segurança (de hora em hora): acerta faturas de empresas do grupo criadas por caminhos sem gancho (API, importação). */
export function syncAll() {
  if (!enabled() || !tenants.currentSlug()) return 0;
  const ids = all(`SELECT d.id FROM docs d LEFT JOIN contacts c ON c.id=d.contact_id
    WHERE d.type='invoice' AND ((c.group_slug IS NOT NULL AND d.status NOT IN ('draft','void') AND d.group_ref IS NULL) OR (d.group_ref IS NOT NULL AND d.status IN ('draft','void')))`).map((r) => r.id);
  for (const i of ids) syncInvoice(i);
  return ids.length;
}

/** O que a tela mostra: na fatura, a conta a pagar na outra empresa e se ela já pagou; na conta a pagar, de onde veio. Lê ao vivo. */
export function info(doc) {
  if (!enabled() || !doc) return null;
  let note = {}; try { note = doc.group_note ? JSON.parse(doc.group_note) : {}; } catch { note = {}; }
  const ref = parseRef(doc.group_ref);
  const partnerSlug = ref?.slug || (doc.contact_id ? get('SELECT group_slug FROM contacts WHERE id=?', doc.contact_id)?.group_slug : null);
  if (!partnerSlug) return note.error ? { error: note.error } : null;
  const out = { company: tenants.tenantName(partnerSlug), error: note.error || null };
  if (ref && tenants.tenantExists(ref.slug)) {
    tenants.inTenant(ref.slug, () => {
      const o = get('SELECT number, status, total, paid FROM docs WHERE id=?', ref.id);
      if (!o) { out.missing = true; return; }
      out.number = o.number; out.status = o.status; out.total = o.total; out.paid = o.paid;
      out.paidDate = get('SELECT MAX(date) AS d FROM payments WHERE doc_id=?', ref.id)?.d || null;
    });
  }
  out.kind = doc.type === 'invoice' ? 'bill' : 'invoice';
  return out;
}
