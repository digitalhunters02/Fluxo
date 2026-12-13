// Avisar o Harbor que a pessoa ABRIU uma tela (13/12/2026).
// O que não pode: virar contador de clique, vazar dado de obra ou de cliente, e atrapalhar a
// resposta que o app já entregou.
//   node --test test/harborUso.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { reportUsage, marcarUso, telaDoCaminho, podeMarcar } from "../src/harborLead.js";

const realFetch = globalThis.fetch;
const saved = { url: process.env.HARBOR_API_URL, key: process.env.ADMIN_SUMMARY_KEY };
test.afterEach(() => {
  globalThis.fetch = realFetch;
  for (const [k, v] of [["HARBOR_API_URL", saved.url], ["ADMIN_SUMMARY_KEY", saved.key]]) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});
const ligar = () => {
  process.env.HARBOR_API_URL = "https://harbor-api.example.test/";
  process.env.ADMIN_SUMMARY_KEY = "k".repeat(40);
};

test("o nome da tela sai do caminho, sem id nem bagunça", () => {
  assert.equal(telaDoCaminho("/projects/123/photos"), "projects");
  assert.equal(telaDoCaminho("/invoices?mes=3"), "invoices");
  assert.equal(telaDoCaminho("/"), "");
  assert.equal(telaDoCaminho("/Relatórios"), "relat-rios");
  // alguns produtos montam tudo embaixo de /api: a tela não pode virar "api" em todos eles
  assert.equal(telaDoCaminho("/api/projects/9"), "projects");
  assert.equal(telaDoCaminho("/api"), "");
});

test("manda o uso com a mesma chave do cadastro, e só o e-mail e a tela", async () => {
  ligar();
  let call;
  globalThis.fetch = async (url, init) => { call = { url, init }; return { ok: true, status: 201 }; };
  assert.equal(await reportUsage({ email: " Ana@Acme.test ", feature: "projects" }), true);
  assert.equal(call.url, "https://harbor-api.example.test/api/public/usage");
  assert.equal(call.init.headers["X-Capture-Key"], "k".repeat(40));
  assert.deepEqual(JSON.parse(call.init.body), { email: "ana@acme.test", feature: "projects" });
});

test("uma marcação por tela por hora: não é contador de clique", () => {
  const agora = Date.now();
  assert.equal(podeMarcar("x@y.test|obras", agora), true);
  assert.equal(podeMarcar("x@y.test|obras", agora + 60000), false, "um minuto depois não conta de novo");
  assert.equal(podeMarcar("x@y.test|fotos", agora + 60000), true, "outra tela conta");
  assert.equal(podeMarcar("x@y.test|obras", agora + 61 * 60000), true, "uma hora depois conta de novo");
});

test("sem Harbor configurado, não tenta nada", async () => {
  delete process.env.HARBOR_API_URL;
  let chamou = false;
  globalThis.fetch = async () => { chamou = true; return { ok: true }; };
  assert.equal(await reportUsage({ email: "a@b.test", feature: "x" }), false);
  assert.equal(chamou, false);
});

test("sem e-mail não manda: não daria para ligar com o lead", async () => {
  ligar();
  let chamou = false;
  globalThis.fetch = async () => { chamou = true; return { ok: true }; };
  assert.equal(await reportUsage({ email: "", feature: "obras" }), false);
  assert.equal(chamou, false);
});

/* ---------- o middleware ---------- */
function pedido({ path = "/projects", method = "GET" } = {}) {
  const fns = [];
  return { req: { path, method }, res: { statusCode: 200, on: (ev, fn) => ev === "finish" && fns.push(fn) }, fim: () => fns.forEach((f) => f()) };
}

test("marca depois que a resposta sai, e só quando deu certo", async () => {
  ligar();
  const vistos = [];
  globalThis.fetch = async (url, init) => { vistos.push(JSON.parse(init.body)); return { ok: true }; };
  const mw = marcarUso(() => "pessoa" + vistos.length + "@cliente.test");

  const a = pedido({ path: "/projects/9" });
  let seguiu = false;
  mw(a.req, a.res, () => { seguiu = true; });
  assert.equal(seguiu, true, "o pedido segue na hora: nada espera o Harbor");
  assert.equal(vistos.length, 0, "ainda não marcou: a resposta não saiu");
  a.fim();
  await new Promise((r) => setTimeout(r, 0)); // a busca do e-mail pode ser no banco
  assert.deepEqual(vistos[0], { email: "pessoa0@cliente.test", feature: "projects" });

  const erro = pedido({ path: "/invoices" });
  erro.res.statusCode = 500;
  mw(erro.req, erro.res, () => {});
  erro.fim();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(vistos.length, 1, "pedido que deu erro não conta como uso");
});

test("login, telas públicas e webhook não contam como uso do produto", async () => {
  ligar();
  const vistos = [];
  globalThis.fetch = async (url, init) => { vistos.push(JSON.parse(init.body)); return { ok: true }; };
  const mw = marcarUso(() => "ana@cliente.test");
  for (const p of ["/auth/login", "/public/leads", "/webhooks/twilio", "/billing/portal", "/"]) {
    const x = pedido({ path: p });
    mw(x.req, x.res, () => {});
    x.fim();
  }
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(vistos.length, 0, "nada disso é a pessoa usando o produto");
});

test("quem não está logado não vira uso, e erro ao achar o e-mail não derruba nada", async () => {
  ligar();
  let chamou = false;
  globalThis.fetch = async () => { chamou = true; return { ok: true }; };
  const semEmail = pedido({ path: "/projects" });
  marcarUso(() => "")(semEmail.req, semEmail.res, () => {});
  semEmail.fim();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(chamou, false);

  const quebrado = pedido({ path: "/projects" });
  marcarUso(() => { throw new Error("banco caiu"); })(quebrado.req, quebrado.res, () => {});
  assert.doesNotThrow(() => quebrado.fim(), "marcar uso nunca pode estourar em cima da resposta");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(chamou, false);
});
