import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App.jsx';
import './planPreview'; // "ver como plano" do dono: manda X-Preview-Plan nos pedidos ao servidor (o servidor só obedece ao dono)
import './index.css';

import { forceRefresh } from './api.js';

// Endereço com ?atualizar=1 (ou ?refresh=1): limpa a versão guardada no aparelho e o login antigo, e abre a versão nova.
const q = new URLSearchParams(window.location.search);
if (q.has('atualizar') || q.has('refresh') || q.has('actualizar')) forceRefresh();
else ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode><BrowserRouter><App /></BrowserRouter></React.StrictMode>,
);

// Keep installed copies (home-screen apps) from sticking to an old build: a new service worker takes
// over immediately (skipWaiting + clients.claim in sw.js) and we reload once.
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloaded) return;
    reloaded = true;
    window.location.reload();
  });
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').then((reg) => reg.update().catch(() => {})).catch(() => {});
  });
}
