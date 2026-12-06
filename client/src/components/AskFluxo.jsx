import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { t, lang, localeFor } from '../i18n.jsx';
import { api } from '../api.js';
import { money } from '../format.js';
import { Button, useAction } from './ui.jsx';
import { TITLE, detailText } from '../pages/Assistant.jsx';
import { useCompanies, switchCompany } from './CompanySwitcher.jsx';

// "Pergunte ao Fluxo": botão de IA que fica em toda tela. A IA só recebe os números já calculados das suas empresas
// e só lê (não lança, não envia, não paga). Sem IA no plano ou no servidor, mostra a lista de pendências pronta.
const SUGGEST = () => [t('What is pending today?'), t('Who owes me money?'), t('Which bills are due this week?'), t('How is the month going?'), t('What taxes do I owe?')];
const REASON = () => ({
  plan: t('The AI assistant is not included in your plan. Here is your list, straight from your books:'),
  not_configured: t('The AI assistant is not connected on this server yet. Here is your list, straight from your books:'),
  limit: t('You used all your AI requests for this month. Here is your list, straight from your books:'),
  template: t('The AI answer did not match your numbers, so here is your list straight from your books:'),
});
const Speech = typeof window !== 'undefined' ? (window.SpeechRecognition || window.webkitSpeechRecognition) : null;

function Pending({ data }) {
  const titles = TITLE();
  const many = data.pending.length > 1;
  return (
    <div className="space-y-3">
      {data.pending.map((c) => {
        const lines = [];
        if (c.overdue?.n) lines.push(t('Overdue invoices: {0} · {1}', [c.overdue.n, money(c.overdue.v)]));
        if (c.billsSoon?.n) lines.push(t('Bills due in 7 days or late: {0} · {1}', [c.billsSoon.n, money(c.billsSoon.v)]));
        if (c.bankProblems) lines.push(t('Bank connections needing attention: {0}', [c.bankProblems]));
        for (const it of c.pending) { const d = detailText({ ...it, status: 'todo' }); lines.push(d ? `${titles[it.key] || it.key} · ${d}` : (titles[it.key] || it.key)); }
        return (
          <div key={c.slug || 'here'}>
            {many && <p className="font-medium">{c.company}</p>}
            {lines.length ? <ul className="ml-4 list-disc space-y-0.5">{lines.map((l, i) => <li key={i}>{l}</li>)}</ul> : <p className="text-slate-500">{t('Nothing pending. All caught up!')}</p>}
          </div>
        );
      })}
    </div>
  );
}

export default function AskFluxo() {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [scope, setScope] = useState('all');
  const [chat, setChat] = useState([]); // { q, a }
  const [listening, setListening] = useState(false);
  const [speaking, setSpeaking] = useState(-1);
  const [run, busy] = useAction();
  const c = useCompanies();
  const nav = useNavigate();
  const end = useRef(null);
  const rec = useRef(null);
  const many = c.enabled && c.companies.length > 1;
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [chat, busy]);
  useEffect(() => { if (!open) { window.speechSynthesis?.cancel(); rec.current?.stop?.(); } }, [open]);
  useEffect(() => { if (!open) return undefined; const esc = (e) => e.key === 'Escape' && setOpen(false); window.addEventListener('keydown', esc); return () => window.removeEventListener('keydown', esc); }, [open]);

  const ask = async (text) => {
    const question = String(text || '').trim();
    if (!question || busy) return;
    setQ('');
    const a = await run(() => api.post('/ai/ask', { question, scope: many ? scope : 'here', lang }));
    if (a) setChat((h) => [...h, { q: question, a }]);
  };
  const go = async (l) => {
    if (l.slug && c.current && l.slug !== c.current) { await run(() => switchCompany(l.slug, l.path)); return; }
    setOpen(false); nav(l.path);
  };
  const mic = () => {
    if (!Speech) return;
    if (listening) { rec.current?.stop(); return; }
    const r = new Speech();
    r.lang = localeFor(); r.interimResults = false; r.maxAlternatives = 1;
    r.onresult = (e) => { const said = e.results?.[0]?.[0]?.transcript || ''; setQ(said); if (said) ask(said); };
    r.onend = () => setListening(false); r.onerror = () => setListening(false);
    rec.current = r; setListening(true); r.start();
  };
  const listen = (i, text) => {
    const s = window.speechSynthesis;
    if (!s) return;
    if (speaking === i) { s.cancel(); setSpeaking(-1); return; }
    s.cancel();
    const u = new SpeechSynthesisUtterance(text); u.lang = localeFor();
    u.onend = () => setSpeaking(-1); u.onerror = () => setSpeaking(-1);
    setSpeaking(i); s.speak(u);
  };

  if (!open) {
    return (
      <button type="button" data-testid="ask-fluxo" onClick={() => setOpen(true)} aria-label={t('Ask Fluxo')}
        className="no-print fixed z-30 flex items-center gap-2 rounded-full bg-brand-600 px-4 py-3 text-sm font-semibold text-white shadow-lg hover:bg-brand-700"
        style={{ right: 'calc(16px + env(safe-area-inset-right, 0px))', bottom: 'calc(16px + env(safe-area-inset-bottom, 0px))' }}>
        <span aria-hidden="true">✨</span><span className="hidden sm:inline">{t('Ask Fluxo')}</span>
      </button>
    );
  }
  return (
    <div role="dialog" aria-label={t('Ask Fluxo')} data-testid="ask-panel"
      className="no-print fixed inset-x-0 bottom-0 z-50 flex max-h-[85dvh] flex-col rounded-t-2xl bg-white shadow-2xl sm:inset-x-auto sm:bottom-4 sm:right-4 sm:max-h-[min(640px,85dvh)] sm:w-[400px] sm:rounded-2xl"
      style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}>
      <header className="flex items-center gap-2 border-b border-slate-100 px-4 py-3">
        <span aria-hidden="true">✨</span><h2 className="flex-1 font-semibold text-slate-900">{t('Ask Fluxo')}</h2>
        <button type="button" onClick={() => setOpen(false)} aria-label={t('Close')} className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700">✕</button>
      </header>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-3 text-sm">
        {many && (
          <div className="grid grid-cols-2 gap-1 rounded-lg bg-slate-100 p-1 text-xs" role="radiogroup" aria-label={t('Which companies')}>
            {[['here', t('This company')], ['all', t('All my companies ({0})', [c.companies.length])]].map(([k, l]) => (
              <button key={k} type="button" role="radio" aria-checked={scope === k} onClick={() => setScope(k)} className={`rounded-md px-2 py-1.5 ${scope === k ? 'bg-white font-medium text-slate-900 shadow-sm' : 'text-slate-600'}`}>{l}</button>
            ))}
          </div>
        )}
        {!chat.length && <>
          <p className="text-slate-600">{t('Ask about your money in plain words. Fluxo answers only with the numbers in your books, and it only reads: it never posts, sends or pays anything.')}</p>
          <div className="flex flex-wrap gap-2">{SUGGEST().map((s) => <button key={s} type="button" onClick={() => ask(s)} disabled={busy} className="rounded-full border border-brand-200 bg-brand-50 px-3 py-1.5 text-xs text-brand-700 hover:bg-brand-100">{s}</button>)}</div>
        </>}
        {chat.map((m, i) => (
          <div key={i} className="space-y-2">
            <p className="ml-8 rounded-2xl rounded-br-sm bg-brand-600 px-3 py-2 text-white">{m.q}</p>
            <div className="mr-4 rounded-2xl rounded-bl-sm bg-slate-100 px-3 py-2 text-slate-800" data-testid="ask-answer">
              {m.a.text ? <p className="whitespace-pre-wrap break-words">{m.a.text}</p> : <><p className="mb-2 text-slate-600">{REASON()[m.a.source === 'template' ? 'template' : m.a.reason] || ''}</p><Pending data={m.a} /></>}
              {m.a.links?.length > 0 && <div className="mt-2 flex flex-wrap gap-2">{m.a.links.map((l) => (
                <button key={`${l.slug}${l.path}`} type="button" onClick={() => go(l)} className="rounded-lg bg-white px-2.5 py-1 text-xs font-medium text-brand-700 shadow-sm hover:bg-brand-50">
                  {t(l.label, l.vars)}{many && l.slug !== c.current ? ` · ${l.company}` : ''} →
                </button>))}</div>}
              {m.a.text && window.speechSynthesis && <button type="button" onClick={() => listen(i, m.a.text)} className="mt-2 text-xs text-slate-500 underline">{speaking === i ? t('Stop') : t('Listen')}</button>}
            </div>
          </div>
        ))}
        {busy && <p className="text-slate-500">{t('Looking at your books…')}</p>}
        <div ref={end} />
      </div>
      <form className="flex items-center gap-2 border-t border-slate-100 p-3" onSubmit={(e) => { e.preventDefault(); ask(q); }}>
        {Speech && <button type="button" onClick={mic} aria-label={listening ? t('Stop listening') : t('Speak your question')} className={`inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full ${listening ? 'bg-rose-500 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>🎤</button>}
        <input className="field min-w-0 flex-1" value={q} onChange={(e) => setQ(e.target.value)} maxLength={500} placeholder={listening ? t('Listening…') : t('Type your question')} aria-label={t('Your question')} />
        <Button disabled={busy || !q.trim()}>{t('Ask')}</Button>
      </form>
    </div>
  );
}
