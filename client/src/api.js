import { t, tr } from './i18n.jsx';
const KEY = 'fluxo_token';
export const API_URL = '/api'; // endereço do servidor (usado também pelo selo de plano para o 'ver como plano')
// "Manter conectado neste aparelho": marcado = localStorage (fica depois de fechar o app); desmarcado = sessionStorage (sai ao fechar).
export const getToken = () => { try { return localStorage.getItem(KEY) || sessionStorage.getItem(KEY); } catch { return null; } };
export const setToken = (t, remember) => {
  try {
    if (!t) { localStorage.removeItem(KEY); sessionStorage.removeItem(KEY); return; }
    const keep = remember ?? !(sessionStorage.getItem(KEY) && !localStorage.getItem(KEY)); // sem escolha: fica onde já estava
    (keep ? localStorage : sessionStorage).setItem(KEY, t);
    (keep ? sessionStorage : localStorage).removeItem(KEY);
  } catch { /* ignore */ }
};
/** Atualiza o app à força: tira o service worker e os arquivos guardados, sai da conta e recarrega do servidor. */
export async function forceRefresh() {
  try { const regs = await navigator.serviceWorker?.getRegistrations?.(); await Promise.all((regs || []).map((r) => r.unregister())); } catch { /* ignore */ }
  try { const keys = await caches.keys(); await Promise.all(keys.map((k) => caches.delete(k))); } catch { /* ignore */ }
  setToken(null);
  window.location.replace(`/?v=${Date.now()}`);
}
let onUnauthorized = () => {};
let askReauth = null; // janela "confirme a senha": devolve uma promessa de true/false
export const setReauthHandler = (fn) => { askReauth = fn; };
export const setUnauthorizedHandler = (fn) => { onUnauthorized = fn; };

async function req(method, path, body, retried = false) {
  const res = await fetch(API_URL + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(getToken() ? { Authorization: `Bearer ${getToken()}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && getToken() && !data.needs_2fa) onUnauthorized();
    // ação sensível e a empresa pede a senha de novo: abre a janela e repete o pedido uma vez
    if (res.status === 403 && data.code === 'reauth_required' && askReauth && !retried && (await askReauth())) return req(method, path, body, true);
    const err = new Error(data.error ? tr(data.error) : t('Error {0}', [res.status]));
    err.data = data;
    throw err;
  }
  return data;
}
/** Baixa um arquivo da API (com o mesmo tratamento de sessão vencida e de "confirme a senha" das outras chamadas). */
export async function downloadFile(path, fallbackName, retried = false) {
  const res = await fetch(API_URL + path, { headers: getToken() ? { Authorization: `Bearer ${getToken()}` } : {} });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && getToken()) onUnauthorized();
    if (res.status === 403 && data.code === 'reauth_required' && askReauth && !retried && (await askReauth())) return downloadFile(path, fallbackName, true);
    throw new Error(data.error ? tr(data.error) : t('Error {0}', [res.status]));
  }
  const name = /filename="?([^";]+)"?/.exec(res.headers.get('content-disposition') || '')?.[1] || fallbackName;
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
}
/** Gera um arquivo por POST (com corpo, ex.: { reviewed: true }) e baixa. Erros chegam traduzidos, com err.data (ex.: missing). */
export async function downloadPost(path, body, fallbackName, retried = false) {
  const res = await fetch(API_URL + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(getToken() ? { Authorization: `Bearer ${getToken()}` } : {}) }, body: JSON.stringify(body || {}) });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && getToken()) onUnauthorized();
    if (res.status === 403 && data.code === 'reauth_required' && askReauth && !retried && (await askReauth())) return downloadPost(path, body, fallbackName, true);
    const err = new Error(data.error ? tr(data.error) : t('Error {0}', [res.status])); err.data = data; throw err;
  }
  const name = /filename="?([^";]+)"?/.exec(res.headers.get('content-disposition') || '')?.[1] || fallbackName;
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  return name;
}
export const api = { get: (p) => req('GET', p), post: (p, b = {}) => req('POST', p, b), put: (p, b = {}) => req('PUT', p, b), del: (p) => req('DELETE', p) };
export const qs = (o) => { const p = new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== '' && v !== null)); const s = p.toString(); return s ? `?${s}` : ''; };
