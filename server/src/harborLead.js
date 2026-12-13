// Tells Harbor (Impact Digital's admin CRM) about a new trial signup so it shows up
// under Leads with the product name. Fire-and-forget: a signup must never wait on,
// or fail because of, Harbor.
//   - Active only when HARBOR_API_URL is set (e.g. https://harbor-api.example.com).
//   - Authenticates with this product's ADMIN_SUMMARY_KEY (the same secret Harbor
//     already uses to read the product) in the X-Capture-Key header.
//   - 5 s timeout; errors are logged without the URL, key or payload.
//   - Never sends passwords or tokens: only name, e-mail, company and plan/trial notes.
const PRODUCT_NAME = "Fluxo";

function reportLead(lead = {}) {
  try {
    const base = String(process.env.HARBOR_API_URL || "").trim().replace(/\/+$/, "");
    const key = process.env.ADMIN_SUMMARY_KEY;
    const fetchFn = globalThis.fetch;
    if (!base || !key || typeof fetchFn !== "function") return Promise.resolve(false);
    const email = String(lead.email || "").trim();
    const company = String(lead.company || "").trim();
    const name = String(lead.name || "").trim() || company || email.split("@")[0];
    if (!name) return Promise.resolve(false);

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    if (timer.unref) timer.unref();
    return fetchFn(`${base}/api/public/leads`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Capture-Key": key },
      body: JSON.stringify({
        name,
        email,
        company,
        product: PRODUCT_NAME,
        source: "Trial signup",
        notes: String(lead.notes || "").slice(0, 500),
      }),
      signal: ctrl.signal,
    })
      .then((res) => {
        if (!res.ok) console.error(`[harbor-lead] Harbor answered HTTP ${res.status}`);
        return res.ok;
      })
      .catch((err) => {
        console.error(`[harbor-lead] could not reach Harbor: ${err && err.name === "AbortError" ? "timeout" : (err && err.message) || "error"}`);
        return false;
      })
      .finally(() => clearTimeout(timer));
  } catch (err) {
    console.error(`[harbor-lead] skipped: ${(err && err.message) || "error"}`);
    return Promise.resolve(false);
  }
}

// ---------------------------------------------------------------------------
// Avisar o Harbor que a pessoa USOU o produto, e que tela abriu (13/12/2026).
//
// POR QUE: o Harbor sabia quem se cadastrou e quem assinou, mas não sabia quem chegou a abrir.
// Sem isso, "nunca entrou" e "entrou e parou" caem no mesmo balde — e são dois problemas
// opostos, que pedem mensagens opostas.
//
// Vai pela MESMA chave do cadastro. Só o e-mail, a data e o nome da tela: nenhum dado de obra,
// cliente ou nota fiscal sai daqui. Dispara e esquece: nunca atrasa nem derruba o pedido.
// ---------------------------------------------------------------------------

/** Uma marcação por tela por hora, por pessoa: não é contador de clique. */
const ESPERA_MS = 60 * 60 * 1000;
const ultimo = new Map();

function podeMarcar(chave, agora = Date.now()) {
  const quando = ultimo.get(chave);
  if (quando && agora - quando < ESPERA_MS) return false;
  ultimo.set(chave, agora);
  if (ultimo.size > 5000) for (const [k, v] of ultimo) if (agora - v > ESPERA_MS) ultimo.delete(k);
  return true;
}

/** Nome da tela a partir do caminho: "/projects/123/photos" vira "projects". */
function telaDoCaminho(caminho) {
  const partes = String(caminho || "").split("?")[0].split("/").filter(Boolean);
  // alguns produtos montam tudo embaixo de /api: aí a tela é o pedaço seguinte
  const p = (partes[0] === "api" ? partes[1] : partes[0]) || "";
  return p.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").slice(0, 60);
}

function reportUsage({ email, feature }) {
  try {
    const base = String(process.env.HARBOR_API_URL || "").trim().replace(/\/+$/, "");
    const key = process.env.ADMIN_SUMMARY_KEY;
    const fetchFn = globalThis.fetch;
    const mail = String(email || "").trim().toLowerCase();
    if (!base || !key || typeof fetchFn !== "function" || !mail) return Promise.resolve(false);
    if (!podeMarcar(`${mail}|${feature}`)) return Promise.resolve(false);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    if (timer.unref) timer.unref();
    return fetchFn(`${base}/api/public/usage`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Capture-Key": key },
      body: JSON.stringify({ email: mail, feature }),
      signal: ctrl.signal,
    })
      .then((res) => res.ok)
      .catch(() => false)
      .finally(() => clearTimeout(timer));
  } catch {
    return Promise.resolve(false);
  }
}

/**
 * Middleware: depois que a resposta sai, marca a tela que a pessoa abriu.
 * Roda no fim de propósito — aí o login já colocou o usuário no pedido, e nada do que
 * acontece aqui pode atrasar ou quebrar a resposta que já foi entregue.
 * `acharEmail(req)` é do produto, porque cada um guarda o e-mail no seu lugar.
 */
function marcarUso(acharEmail) {
  return function (req, res, next) {
    res.on("finish", () => {
      // acharEmail pode consultar o banco (alguns produtos só têm o id no pedido), então aceita
      // promessa. Sai tudo dentro de um try: marcar uso nunca pode atrapalhar nada.
      (async () => {
        try {
          if (res.statusCode >= 400 || req.method === "OPTIONS") return;
          const tela = telaDoCaminho(req.path);
          if (!tela || ["auth", "public", "webhooks", "billing", "health"].includes(tela)) return;
          const email = await acharEmail(req);
          if (email) await reportUsage({ email, feature: tela });
        } catch {
          /* nunca atrapalha */
        }
      })();
    });
    next();
  };
}

export { reportLead, reportUsage, marcarUso, telaDoCaminho, podeMarcar, PRODUCT_NAME };
