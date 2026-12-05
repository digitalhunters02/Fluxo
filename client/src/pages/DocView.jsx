import { METHOD_KEYS, PLATFORM_KEYS, methodLabel } from '../methods.js';
import { withBankDup } from '../bankDup.js';
import { t } from '../i18n.jsx';
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, downloadFile } from '../api.js';
import { date, fromCents, money, number, toCents, today } from '../format.js';
import { Badge, Button, Card, ErrorBox, Field, Input, Loading, Modal, PageHeader, Select, Table, useAction, useLoad, useToast } from '../components/ui.jsx';
import { useAuth } from '../App.jsx';
import { AiCollectionButton } from '../components/AiAssist.jsx';
import PlanBadge, { usePlanGate } from '../PlanBadge.jsx';
import { shareUrls } from '../share.js';

const NAMES = { invoice: t('Invoice'), estimate: t('Estimate'), bill: t('Bill'), credit: t('Credit memo'), po: t('Purchase order') };

function ApplyCreditModal({ credit, onClose, onDone }) {
  const [act, busy] = useAction();
  const { data } = useLoad(() => api.get('/docs/invoice'));
  const invoices = (data || []).filter((i) => i.contact_id === credit.contact_id && ['sent', 'partial'].includes(i.status) && i.balance > 0);
  const [f, setF] = useState({ invoice_id: '', amount: '', date: today() });
  const inv = invoices.find((i) => String(i.id) === String(f.invoice_id || invoices[0]?.id));
  const amount = f.amount === '' ? fromCents(Math.min(credit.balance, inv?.balance || 0)) : f.amount;
  return (
    <Modal title={t('Apply credit to an invoice')} onClose={onClose} footer={<><Button variant="ghost" onClick={onClose}>{t('Cancel')}</Button>
      <Button disabled={busy || !inv} onClick={async () => { const r = await act(() => api.post(`/doc/${credit.id}/apply-credit`, { invoice_id: inv.id, amount: toCents(amount), date: f.date }), t('Credit applied')); if (r) onDone(); }}>{t('Apply')}</Button></>}>
      {invoices.length === 0 ? <p className="text-sm text-slate-500">{t('This customer has no open invoices.')}</p> : (
        <div className="grid grid-cols-2 gap-3">
          <Field label={t('Invoice')} className="col-span-2"><Select value={inv?.id || ''} onChange={(e) => setF({ ...f, invoice_id: e.target.value, amount: '' })}>{invoices.map((i) => <option key={i.id} value={i.id}>{i.number} — {money(i.balance)}</option>)}</Select></Field>
          <Field label={t('Amount')} hint={`${t('Credit balance:')} ${money(credit.balance)}`}><Input inputMode="decimal" value={amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
          <Field label={t('Date')}><Input type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></Field>
        </div>)}
    </Modal>
  );
}

/** Enviar pelo Fluxo: a pessoa vê e edita assunto e texto, escolhe anexar o PDF e só então envia. */
function EmailModal({ doc, onClose, onDone, link }) {
  const [run, busy] = useAction();
  const toast = useToast();
  const { data, loading, error } = useLoad(() => api.get(`/doc/${doc.id}/emails`), [doc.id]);
  const [f, setF] = useState(null);
  useEffect(() => { if (data && !f) setF({ ...data.draft, attach_pdf: true }); }, [data, f]);
  const ready = data?.ready !== false;
  const send = async () => { const r = await run(() => api.post(`/doc/${doc.id}/email`, { to: f.to, subject: f.subject, message: f.message, attach_pdf: f.attach_pdf }), t('Email sent to {0}', [f.to])); if (r) onDone(); };
  return (
    <Modal title={t('Email {0}', [doc.number])} wide onClose={onClose} footer={<><Button variant="ghost" onClick={onClose}>{t('Cancel')}</Button><Button disabled={busy || !f || !f.to || !ready} onClick={send}>{busy ? t('Please wait…') : t('Send')}</Button></>}>
      {loading && <Loading />}
      {error && <p className="rounded-lg bg-rose-50 p-3 text-sm text-rose-700" role="alert">{error}</p>}
      {data && !ready && (
        <div className="mb-3 rounded-lg bg-amber-50 p-3 text-sm text-amber-800" role="alert" data-testid="email-not-configured">
          <p className="font-medium">{t('Email is not set up on this server yet.')}</p>
          <p className="mt-1">{t('Nothing will be sent from here until the administrator configures an email provider. Meanwhile, copy the link or download the PDF and send it yourself.')}</p>
          <div className="mt-2 flex flex-wrap gap-2"><Button variant="ghost" onClick={async () => { try { await navigator.clipboard.writeText(link); toast(t('Link copied')); } catch { prompt(t('Copy the link:'), link); } }}>{t('Copy link')}</Button></div>
        </div>)}
      {f && (
        <div className="grid gap-3">
          <Field label={t('To')}><Input type="email" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} /></Field>
          <Field label={t('Subject')}><Input value={f.subject} maxLength={200} onChange={(e) => setF({ ...f, subject: e.target.value })} /></Field>
          <Field label={t('Message')} hint={t('You can change the text. The link to view the document online is added at the end.')}><textarea className="field" rows={8} maxLength={4000} value={f.message} onChange={(e) => setF({ ...f, message: e.target.value })} /></Field>
          <label className="flex items-center gap-2 text-sm text-slate-700"><input type="checkbox" checked={f.attach_pdf} onChange={(e) => setF({ ...f, attach_pdf: e.target.checked })} />{t('Attach the PDF')}</label>
          <div><Button variant="ghost" onClick={() => run(() => downloadFile(`/doc/${doc.id}/pdf`, `${doc.number}.pdf`))}>{t('Download the PDF to check it')}</Button></div>
        </div>)}
    </Modal>
  );
}

/** Quem enviou o quê e quando; falhas aparecem como falhas (nunca como enviado). */
function EmailHistory({ docId, refreshKey }) {
  const { data } = useLoad(() => api.get(`/doc/${docId}/emails`).catch(() => null), [docId, refreshKey]);
  const rows = data?.history || [];
  if (!rows.length) return null;
  return (
    <Card title={t('Emails sent')} className="no-print mx-auto mt-4 max-w-4xl" pad={false}>
      <ul className="divide-y divide-slate-100">
        {rows.map((r) => (
          <li key={r.id} data-testid="email-history-row" className="px-5 py-3 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <span className="font-medium break-all">{r.to_addr}</span>
              {r.status === 'sent' ? <span className="text-emerald-700">{r.with_pdf ? t('Sent with PDF') : t('Sent')}</span> : <span className="text-rose-700">{t('Not sent')}</span>}
            </div>
            <div className="mt-0.5 break-words text-slate-600">{r.subject}</div>
            <div className="mt-0.5 text-xs text-slate-500">{date(r.created_at.slice(0, 10))} {r.created_at.slice(11, 16)}{r.user_name ? ` · ${t('By')} ${r.user_name}` : ''}</div>
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** Fatura para outra empresa do mesmo grupo (ou conta a pagar que veio de uma): mostra o espelho na outra empresa e se ela já pagou. */
function GroupNotice({ d, w, onSync }) {
  const [run, busy] = useAction();
  const g = d.group;
  if (!g) return null;
  const warn = g.error || g.missing;
  return (
    <div data-testid="group-notice" className={`no-print mx-auto mb-4 max-w-4xl rounded-xl border px-4 py-3 text-sm ${warn ? 'border-amber-300 bg-amber-50 text-amber-900' : 'border-brand-100 bg-brand-50 text-slate-700'}`}>
      {g.kind === 'bill' ? <>
        <p className="font-medium">{g.number ? t('Group company: this invoice became bill {0} in {1}.', [g.number, g.company]) : t('Group company: {0}.', [g.company])}</p>
        {g.number && g.status !== 'void' && (g.paid > 0
          ? <p className="mt-1">{g.paid >= g.total ? t('{0} paid this bill in full on {1}.', [g.company, date(g.paidDate)]) : t('{0} paid {1} of {2} on {3}.', [g.company, money(g.paid), money(g.total), date(g.paidDate)])} {d.balance > 0 && t('Record the payment here when the money arrives in your bank.')}</p>
          : <p className="mt-1 text-slate-600">{t('{0} has not paid it yet.', [g.company])}</p>)}
      </> : <p className="font-medium">{g.number ? t('This bill came from invoice {0} of {1} (group company). Changes are made there.', [g.number, g.company]) : t('Group company: {0}.', [g.company])}</p>}
      {g.missing && <p className="mt-1">{t('The document in the other company was deleted.')}</p>}
      {g.error && <p className="mt-1">{t(g.error)}</p>}
      {g.kind === 'bill' && w && warn && <Button variant="ghost" className="mt-2" disabled={busy} onClick={() => run(async () => { await api.post(`/doc/${d.id}/group-sync`); onSync(); }, t('Done'))}>{t('Try again')}</Button>}
    </div>
  );
}

function RefundModal({ credit, onClose, onDone }) {
  const [act, busy] = useAction();
  const { data: accounts } = useLoad(() => api.get('/banking/accounts'));
  const banks = (accounts || []).filter((a) => a.subtype === 'bank');
  const [f, setF] = useState({ account_id: '', amount: fromCents(credit.balance), date: today() });
  return (
    <Modal title={t('Refund the customer')} onClose={onClose} footer={<><Button variant="ghost" onClick={onClose}>{t('Cancel')}</Button>
      <Button disabled={busy || !banks.length} onClick={async () => { const r = await act(() => api.post(`/doc/${credit.id}/refund`, { account_id: Number(f.account_id || banks[0].id), amount: toCents(f.amount), date: f.date }), t('Refund recorded')); if (r) onDone(); }}>{t('Record refund')}</Button></>}>
      <div className="grid grid-cols-2 gap-3">
        <Field label={t('Pay from')} className="col-span-2"><Select value={f.account_id || banks[0]?.id || ''} onChange={(e) => setF({ ...f, account_id: e.target.value })}>{banks.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</Select></Field>
        <Field label={t('Amount')} hint={`${t('Credit balance:')} ${money(credit.balance)}`}><Input inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
        <Field label={t('Date')}><Input type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></Field>
      </div>
      <p className="mt-3 text-xs text-slate-400">{t('This records the money going out in your books. Send the actual refund from your bank.')}</p>
    </Modal>
  );
}

function PaymentModal({ doc, onClose, onDone }) {
  const [run, busy] = useAction();
  const { data: accounts } = useLoad(() => api.get('/banking/accounts').catch(() => api.get('/accounts/lookup')));
  const [f, setF] = useState({ date: today(), amount: fromCents(doc.balance), account_id: '', method: '', ref: '' });
  const list = (accounts || []).filter((a) => a.subtype === 'bank' || a.subtype === 'credit_card');
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const save = async () => {
    const r = await run(() => withBankDup((x) => api.post(`/doc/${doc.id}/payments`, { ...f, amount: toCents(f.amount), account_id: Number(f.account_id || list[0]?.id), ...x })), t('Payment recorded'));
    if (r) onDone(r);
  };
  return (
    <Modal title={doc.type === 'invoice' ? t('Record payment received') : t('Record payment')} onClose={onClose} footer={<><Button variant="ghost" onClick={onClose}>{t('Cancel')}</Button><Button disabled={busy} onClick={save}>{t('Confirm')}</Button></>}>
      <div className="grid grid-cols-2 gap-3">
        <Field label={t('Date')}><Input type="date" value={f.date} onChange={set('date')} /></Field>
        <Field label={t('Amount')} hint={t('Balance: {0}', [money(doc.balance)])}><Input inputMode="decimal" value={f.amount} onChange={set('amount')} /></Field>
        <Field label={doc.type === 'invoice' ? t('Deposit to') : t('Pay from')} className="col-span-2"><Select value={f.account_id || list[0]?.id || ''} onChange={set('account_id')}>{list.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</Select></Field>
        <Field label={t('Method')} hint={doc.type === 'bill' && PLATFORM_KEYS.includes(f.method) ? t('Card and payment-app payments are reported by the payment company on Form 1099-K, not 1099-NEC. Fluxo records the expense but leaves it out of the 1099-NEC total.') : ''}><Select value={f.method} onChange={set('method')}><option value="">—</option>{METHOD_KEYS.map((k) => <option key={k} value={k}>{methodLabel(k)}</option>)}</Select></Field>
        <Field label={t('Reference')}><Input value={f.ref} onChange={set('ref')} /></Field>
      </div>
    </Modal>
  );
}

export default function DocView() {
  const { id } = useParams();
  const nav = useNavigate();
  const toast = useToast();
  const { can, settings, user, has } = useAuth();
  const emailGate = usePlanGate('email_invoices');
  const { data: d, loading, error, reload } = useLoad(() => api.get(`/doc/${id}`), [id]);
  const [run, busy] = useAction();
  const [paying, setPaying] = useState(false);
  const [applying, setApplying] = useState(false);
  const [refunding, setRefunding] = useState(false);
  const [emailing, setEmailing] = useState(false);
  const [sentTick, setSentTick] = useState(0);
  const appr = useLoad(() => (has('approvals') && d?.type === 'bill' ? api.get('/approvals') : null), [id, d?.status, d?.total, d?.approval_status]);
  if (loading) return <Loading />;
  if (error) return <ErrorBox error={error} retry={reload} />;
  const purchase = ['bill', 'po'].includes(d.type);
  const isQuote = ['estimate', 'po'].includes(d.type);
  const mod = purchase ? 'purchases' : 'sales';
  const w = can(mod, true);
  const act = (a, msg) => run(async () => { await api.post(`/doc/${id}/${a}`); reload(); }, msg);
  const link = `${location.origin}/p/${user.tenant ? `${user.tenant}.` : ''}${d.share_token}`; // hospedado: o link leva a empresa junto
  const posted = !isQuote && !['draft', 'void'].includes(d.status);
  const needsApproval = !!appr.data?.pending?.some((p) => p.id === d.id);

  return (
    <>
      <PageHeader title={`${NAMES[d.type]} ${d.number}`} subtitle={<span className="flex items-center gap-2"><Badge status={d.overdue ? 'overdue' : d.status} />{d.project_name && <span>{t('Project:')}{' '}{d.project_name}</span>}</span>}>
        <Button variant="ghost" onClick={() => nav(-1)}>{t('Back')}</Button>
        {!purchase && <Button variant="ghost" onClick={() => window.print()}>{t('Print / PDF')}</Button>}
        {!purchase && <Button variant="ghost" onClick={async () => { try { await navigator.clipboard.writeText(link); toast(t('Link copied')); } catch { prompt(t('Copy the link:'), link); } }}>{t('Copy link')}</Button>}
        {d.type === 'invoice' && posted && d.balance > 0 && w && (() => { const u = shareUrls({ phone: d.contact_phone, text: t('Hi {0}! Here is your invoice {1} for {2} from {3}: {4}', [d.contact_name, d.number, money(d.balance), settings.company_name || '', link]) }); return <><a className="btn btn-ghost" data-testid="share-whatsapp" href={u.whatsapp} target="_blank" rel="noreferrer">{t('Send by WhatsApp')}</a><a className="btn btn-ghost" data-testid="share-sms" href={u.sms}>{t('Send by text message')}</a></>; })()}
        {!purchase && d.contact_email && <a className="btn btn-ghost" href={`mailto:${d.contact_email}?subject=${encodeURIComponent(`${NAMES[d.type]} ${d.number}`)}&body=${encodeURIComponent(t('Hi! Here is the link to view the document: {0}', [link]))}`}>{t('Send by email')}</a>}
        {d.type === 'invoice' && d.overdue && w && <AiCollectionButton docId={d.id} email={d.contact_email} tenant={user.tenant} />}
        {!purchase && posted && w && <Button variant="ghost" data-testid="email-to-customer" data-plan-locked={emailGate.locked ? emailGate.minPlan : undefined} onClick={() => (emailGate.locked ? emailGate.open() : setEmailing(true))}>{t('Email to customer')}<PlanBadge gate="email_invoices" /></Button>}
        {d.type === 'bill' && needsApproval && <span className="rounded bg-amber-100 px-2 py-1 text-xs font-semibold text-amber-800" data-testid="needs-approval">{t('Needs approval')}</span>}
        {w && d.type === 'bill' && needsApproval && <><Button disabled={busy} onClick={() => act('approve', t('Approved'))}>{t('Approve')}</Button><Button variant="ghost" disabled={busy} onClick={() => act('reject', t('Rejected'))}>{t('Reject')}</Button></>}
        {w && !['void', 'invoiced', 'billed'].includes(d.status) && <Link className="btn btn-ghost" to={`/document/${d.type}/${d.id}/edit`}>{t('Edit')}</Link>}
        {w && d.status === 'draft' && ['invoice', 'credit'].includes(d.type) && <Button disabled={busy} onClick={() => act('post', t('Document issued'))}>{t('Issue')}</Button>}
        {w && posted && ['invoice', 'bill'].includes(d.type) && d.balance > 0 && <Button disabled={busy || needsApproval} onClick={() => setPaying(true)}>{d.type === 'invoice' ? t('Record payment received') : t('Record payment')}</Button>}
        {w && d.type === 'credit' && posted && d.balance > 0 && <><Button disabled={busy} onClick={() => setApplying(true)}>{t('Apply to invoice')}</Button><Button variant="ghost" disabled={busy} onClick={() => setRefunding(true)}>{t('Refund')}</Button></>}
        {w && d.type === 'po' && ['draft', 'sent', 'accepted'].includes(d.status) && <Button disabled={busy} onClick={() => run(async () => { const b = await api.post(`/doc/${id}/convert-po`); nav(`/document/${b.id}`); }, t('Converted to bill (draft)'))}>{t('Convert to bill')}</Button>}
        {w && d.type === 'estimate' && ['draft', 'sent', 'accepted'].includes(d.status) && <Button disabled={busy} onClick={() => run(async () => { const inv = await api.post(`/doc/${id}/convert`); nav(`/document/${inv.id}`); }, t('Converted to invoice (draft)'))}>{t('Convert to invoice')}</Button>}
      </PageHeader>
      <GroupNotice d={d} w={w} onSync={reload} />
      <Card className="mx-auto max-w-4xl">
        <div className="flex flex-wrap justify-between gap-6 border-b border-slate-100 pb-5">
          <div>{settings.company_logo && <img src={settings.company_logo} alt="" className="mb-2 max-h-14" />}<div className="text-lg font-semibold">{settings.company_name}</div>{settings.company_tax_id && <div className="text-sm text-slate-500">{settings.company_tax_id}</div>}</div>
          <div className="text-right text-sm"><div className="text-xl font-semibold">{NAMES[d.type].toUpperCase()}</div><div className="text-slate-500">{d.number}</div></div>
        </div>
        <div className="grid gap-4 py-5 text-sm sm:grid-cols-3">
          <div><div className="text-xs uppercase text-slate-500">{purchase ? t('Vendor') : t('Customer')}</div><div className="font-medium">{d.contact_name}</div></div>
          <div><div className="text-xs uppercase text-slate-500">{t('Issued')}</div>{date(d.issue_date)}</div>
          <div><div className="text-xs uppercase text-slate-500">{isQuote ? t('Valid until') : t('Due')}</div>{date(d.due_date)}</div>
        </div>
        <Table head={[t('Description'), { label: t('Qty'), right: true }, { label: t('Price'), right: true }, ...(purchase ? [] : [{ label: t('Tax§short'), right: true }]), { label: t('Total'), right: true }]}>
          {d.lines.map((l) => (
            <tr key={l.id}><td className="td">{l.description || l.item_name}</td><td className="td num text-right">{number(l.qty, 3)}</td><td className="td num text-right">{money(l.unit_price)}</td>
              {!purchase && <td className="td num text-right">{l.tax_rate ? `${number(l.tax_rate)}%` : '—'}</td>}<td className="td num text-right">{money(l.amount)}</td></tr>
          ))}
        </Table>
        <dl className="ml-auto mt-4 w-full max-w-xs space-y-1.5 text-sm">
          <div className="flex justify-between"><dt className="text-slate-500">{t('Subtotal')}</dt><dd className="num">{money(d.subtotal)}</dd></div>
          {!purchase && <div className="flex justify-between"><dt className="text-slate-500">{t('Taxes')}</dt><dd className="num">{money(d.tax)}</dd></div>}
          <div className="flex justify-between border-t border-slate-200 pt-2 text-base font-semibold"><dt>{t('Total')}</dt><dd className="num">{money(d.total)}</dd></div>
          {!isQuote && <><div className="flex justify-between"><dt className="text-slate-500">{d.type === 'credit' ? t('Used') : t('Paid§m')}</dt><dd className="num">{money(d.paid)}</dd></div>
            <div className="flex justify-between font-semibold"><dt>{t('Balance')}</dt><dd className="num">{money(d.balance)}</dd></div></>}
        </dl>
        {d.notes && <p className="mt-5 whitespace-pre-line border-t border-slate-100 pt-4 text-sm text-slate-600">{d.notes}</p>}
        {!purchase && settings.invoice_footer && <p className="mt-4 text-center text-xs text-slate-400">{settings.invoice_footer}</p>}
      </Card>
      {!purchase && <EmailHistory docId={d.id} refreshKey={sentTick} />}
      {d.payments.length > 0 && (
        <Card title={t('Payments')} className="no-print mx-auto mt-4 max-w-4xl" pad={false}>
          <Table head={[t('Date'), t('Account'), t('Method'), t('Ref.'), { label: t('Amount'), right: true }, '']}>
            {d.payments.map((p) => (
              <tr key={p.id}><td className="td">{date(p.date)}</td><td className="td">{p.account_name}</td><td className="td">{methodLabel(p.method) || p.method}</td><td className="td">{p.ref}</td><td className="td num text-right">{money(p.amount)}</td>
                <td className="td text-right">{can('accounting', true) && <button className="text-xs text-rose-600 hover:underline" onClick={() => confirm(t('Delete this payment?')) && run(async () => { await api.del(`/payments/${p.id}`); reload(); }, t('Payment deleted'))}>{t('Delete')}</button>}</td></tr>
            ))}
          </Table>
        </Card>
      )}
      {d.applications?.length > 0 && (
        <Card title={d.type === 'credit' ? t('Where this credit went') : t('Credits applied')} className="no-print mx-auto mt-4 max-w-4xl" pad={false}>
          <Table head={[t('Date'), d.type === 'credit' ? t('Applied to') : t('Credit memo'), { label: t('Amount'), right: true }, '']}>
            {d.applications.map((a) => (
              <tr key={a.id}><td className="td">{date(a.date)}</td><td className="td">{d.type === 'credit' ? (a.invoice_number || `${t('Refund')} — ${a.account_name || ''}`) : a.credit_number}</td><td className="td num text-right">{money(a.amount)}</td>
                <td className="td text-right">{can('sales', true) && <button className="text-xs text-rose-600 hover:underline" onClick={() => confirm(t('Remove this credit application?')) && run(async () => { await api.del(`/credit-applications/${a.id}`); reload(); }, t('Removed'))}>{t('Remove')}</button>}</td></tr>
            ))}
          </Table>
        </Card>
      )}
      {w && (
        <div className="no-print mx-auto mt-4 flex max-w-4xl justify-end gap-2">
          {posted && <Button variant="danger" disabled={busy} onClick={() => confirm(t('Void this document? Its accounting entries will be reversed.')) && act('void', t('Document voided'))}>{t('Void')}</Button>}
          {['draft', 'void', 'accepted', 'declined', 'sent', 'invoiced'].includes(d.status) && isQuote && !['invoiced', 'billed'].includes(d.status) && <>
            {d.status === 'sent' && <Button variant="ghost" onClick={() => act('accept', t('Estimate accepted'))}>{t('Mark as accepted')}</Button>}
            {d.status === 'sent' && <Button variant="ghost" onClick={() => act('decline', t('Estimate declined'))}>{t('Mark as declined')}</Button>}
          </>}
          {['draft', 'void'].includes(d.status) || isQuote ? <Button variant="danger" disabled={busy} onClick={() => confirm(t('Delete permanently?')) && run(async () => { await api.del(`/doc/${id}`); nav(-1); }, t('Deleted'))}>{t('Delete')}</Button> : null}
        </div>
      )}
      {applying && <ApplyCreditModal credit={d} onClose={() => setApplying(false)} onDone={() => { setApplying(false); reload(); }} />}
      {refunding && <RefundModal credit={d} onClose={() => setRefunding(false)} onDone={() => { setRefunding(false); reload(); }} />}
      {emailing && has('email_invoices') && <EmailModal doc={d} link={link} onClose={() => setEmailing(false)} onDone={() => { setEmailing(false); setSentTick((n) => n + 1); reload(); }} />}
      {paying && <PaymentModal doc={d} onClose={() => setPaying(false)} onDone={() => { setPaying(false); reload(); }} />}
    </>
  );
}
