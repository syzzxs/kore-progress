// Harness do kore-progress: roda o index.js num contexto isolado com mocks de
// window/document/fetch e valida a logica pura + a leitura do estado real da
// sessao (naTela + /api/session/active + /api/session/{id} + /message) e do
// progress.json.
// Uso: node harness.mjs <caminho do index.js>
import fs from "node:fs";
import vm from "node:vm";

const file = process.argv[2];
if (!file) {
  console.error("uso: node harness.mjs <index.js>");
  process.exit(2);
}
const raw = fs.readFileSync(file, "utf8");

// expoe os internos do IIFE para teste sem mudar o fonte do plugin
const marker = "})();";
const idx = raw.lastIndexOf(marker);
if (idx < 0) {
  console.error("marcador final do IIFE nao encontrado");
  process.exit(2);
}
const instrumented =
  raw.slice(0, idx) +
  "window.__kpr = { api, basicFromApiBase, interpret, clampPercent, etaText, dataPath, state, readProgress, readSession, readLastMessage, naTela, inSession, producing, fileMatchesSession, checklistPct, refreshEff, paintHud, ensureBase, hardRefresh, diagnose, scanWorking, workingTextHits, get eff() { return eff; }, get effAt() { return effAt; }, get workingCacheAt() { return workingCacheAt; }, get workingHit() { return workingHit; }, get hudBtn() { return hudBtn; } };" +
  raw.slice(idx);

// ---------- mocks ----------
function mkEl(tag = "div", attrs = {}) {
  const el = {
    tagName: tag,
    id: "",
    className: "",
    type: "",
    hidden: false,
    // textContent/innerHTML reais substituem os filhos: os setters abaixo
    // limpam children como o DOM de verdade, para pegar botao apagado no slot.
    _text: "",
    _html: "",
    get textContent() {
      return this._text;
    },
    set textContent(v) {
      this._text = String(v == null ? "" : v);
      this._html = this._text;
      this.children.length = 0;
    },
    get innerHTML() {
      return this._html;
    },
    set innerHTML(v) {
      this._html = String(v == null ? "" : v);
      this._text = "";
      this.children.length = 0;
    },
    style: {},
    attrs: {},
    dataset: {},
    attributes: [],
    children: [],
    listeners: {},
    parentElement: null,
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      if (k.startsWith("data-")) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v);
    },
    getAttribute(k) {
      return k in this.attrs ? this.attrs[k] : null;
    },
    appendChild(c) {
      this.children.push(c);
      return c;
    },
    remove() {},
    focus() {},
    addEventListener(type, fn) {
      (this.listeners[type] || (this.listeners[type] = [])).push(fn);
    },
    removeEventListener(type, fn) {
      const list = this.listeners[type];
      if (!list) return;
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    getBoundingClientRect() {
      return { top: 0, left: 0, width: 100, height: 20, bottom: 20, right: 100 };
    },
    contains(c) {
      return this.children.indexOf(c) !== -1;
    },
  };
  for (const k in attrs) el.setAttribute(k, attrs[k]);
  return el;
}

// mapa de seletores -> elemento para simular o DOM da tela do Kore
function screenSelectors(map) {
  return (sel) => (sel in map ? map[sel] : null);
}

function tabFor(href) {
  return mkEl("a", { href: href });
}

function makeCtx(fetchImpl, opts = {}) {
  const body = mkEl("body");
  const doc = {
    body,
    readyState: "complete",
    createElement: (t, attrs) => mkEl(t, attrs),
    getElementById: () => null,
    querySelector: opts.querySelector || (() => null),
    querySelectorAll: opts.querySelectorAll || (() => []),
    addEventListener() {},
    removeEventListener() {},
  };
  const win = {
    addEventListener() {},
    removeEventListener() {},
    Kore: opts.Kore || { apiBase: "http://127.0.0.1:28897" },
    __koreProgressMounted: false,
  };
  const ctx = {
    window: win,
    document: doc,
    location: opts.location || { protocol: "http:", origin: "http://127.0.0.1:28897" },
    performance: opts.performance || { getEntriesByType: () => [] },
    fetch: fetchImpl,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    AbortController,
    btoa,
    atob,
    URL,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    JSON,
    isFinite,
    parseInt,
    parseFloat,
    NaN,
    Infinity,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  return ctx;
}

let pass = 0;
let fail = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) {
    pass++;
    console.log("  PASS " + name);
  } else {
    fail++;
    failures.push(name + (detail ? " :: " + detail : ""));
    console.log("  FAIL " + name + (detail ? " :: " + detail : ""));
  }
}

function res(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (typeof body === "string") return JSON.parse(body);
      return body;
    },
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

// Servidor local mockado: /api/info sempre responde o schema do probeBase; as
// demais rotas vao para o handler(url, opts). Handler pode devolver:
//   Response mock (res(...)), undefined -> 404 FileNotFoundError, Error -> lanca.
function serverFetch(handler) {
  return async (url, opts) => {
    const u = String(url);
    if (u.endsWith("/api/info")) {
      return res(200, { version: "9.9.9", paths: { tmp: "/tmp" } });
    }
    const out = handler(u, opts);
    if (out === undefined) return res(404, { _tag: "FileNotFoundError", message: "File not found: " });
    if (out instanceof Error) throw out;
    return out;
  };
}

const flush = () => new Promise((r) => setImmediate(r));

// O plugin consulta os dois seletores da titlebar numa unica chamada (igual a
// lara-motor); o mapa do mock precisa da mesma chave combinada.
const SEL_TAB =
  '[data-titlebar-tab-link][aria-current="page"], [data-titlebar-tab][data-active="true"] [data-titlebar-tab-link]';

// Sessao de teste: id, titulo, rodando e ultima mensagem do assistente.
function fakeServer(opts = {}) {
  const db = {
    active: opts.active || {},
    sessions: opts.sessions || {},
    messages: opts.messages || {},
    progress: opts.progress || {
      percent: 0,
      task: "",
      label: "aguardando primeira tarefa",
      updated: "2027-01-01T00:18:38.000Z",
      steps: [],
    },
    fsMode: opts.fsMode || "body", // body | notfound | unauthorized | netfail
    failActive: !!opts.failActive,
  };
  const fetchImpl = serverFetch((u, o) => {
    if (u.indexOf("/api/session/active") !== -1) {
      if (db.failActive) return new Error("ECONNREFUSED");
      return res(200, { data: db.active });
    }
    const msgMatch = /\/api\/session\/([^/]+)\/message\?/.exec(u);
    if (msgMatch) {
      const id = decodeURIComponent(msgMatch[1]);
      return res(200, { data: db.messages[id] || [] });
    }
    const sesMatch = /\/api\/session\/([^/?]+)$/.exec(u);
    if (sesMatch) {
      const id = decodeURIComponent(sesMatch[1]);
      if (!db.sessions[id]) return res(404, { message: "Session not found" });
      return res(200, { data: db.sessions[id] });
    }
    if (u.indexOf("/api/fs/read/") !== -1) {
      if (db.fsMode === "notfound") return res(404, { _tag: "FileNotFoundError", message: "File not found: " });
      if (db.fsMode === "unauthorized") return res(401, { message: "unauthorized" });
      if (db.fsMode === "netfail") return new Error("ECONNREFUSED");
      return res(200, db.progress);
    }
    return undefined;
  });
  return { db, fetchImpl };
}

// ---------- testes ----------
async function main() {
  console.log("== descoberta de base (resource timing) ==");
  {
    const perf = {
      getEntriesByType: () => [
        { name: "http://127.0.0.1:41990/api/internal" }, // daemon: descarta
        { name: "http://127.0.0.1:28897/api/session" },
        { name: "http://127.0.0.1:28897/assets/app.js" }, // fora de /api: descarta
      ],
    };
    const { fetchImpl } = fakeServer({});
    const ctx = makeCtx(fetchImpl, {
      performance: perf,
      Kore: {},
      location: { protocol: "file:", origin: "null" },
    });
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    const base = await ctx.window.__kpr.ensureBase();
    check("base vem do resource timing /api/ (ignora 41990)", base === "http://127.0.0.1:28897", "base=" + base);
  }

  console.log("== naTela: id da sessao aberta (seletor da lara-motor) ==");
  {
    // href absoluto/relativo na aba ativa
    const ctx = makeCtx(
      async () => res(200, {}),
      {
        querySelector: screenSelectors({
          [SEL_TAB]: tabFor("/server/c2lkZWNhcg/session/ses_A?x=1"),
        }),
      }
    );
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    check("href da aba ativa devolve ses_A", ctx.window.__kpr.naTela() === "ses_A", "got=" + ctx.window.__kpr.naTela());

    // variante [data-titlebar-tab][data-active=true] + href com query
    const ctx2 = makeCtx(async () => res(200, {}), {
      querySelector: screenSelectors({
        [SEL_TAB]: tabFor(
          "/server/sidecar/session/ses_B?tab=1"
        ),
      }),
    });
    vm.runInContext(instrumented, ctx2, { filename: "index.js" });
    check("aba ativa via data-active -> ses_B", ctx2.window.__kpr.naTela() === "ses_B");

    // linha ativa da navegacao (dataset.row)
    const row = mkEl("div");
    row.dataset.row = "/server/sidecar/session/ses_C";
    const ctx3 = makeCtx(async () => res(200, {}), {
      querySelector: screenSelectors({ '[data-slot="navigation-row"][data-active="true"]': row }),
    });
    vm.runInContext(instrumented, ctx3, { filename: "index.js" });
    check("navigation-row -> ses_C", ctx3.window.__kpr.naTela() === "ses_C");

    // rascunho e fora de sessao
    const ctx4 = makeCtx(async () => res(200, {}), {
      querySelector: screenSelectors({
        [SEL_TAB]: tabFor("/server/sidecar/draft"),
      }),
    });
    vm.runInContext(instrumented, ctx4, { filename: "index.js" });
    check("href draft -> rascunho", ctx4.window.__kpr.naTela() === "rascunho", "got=" + ctx4.window.__kpr.naTela());

    const ctx5 = makeCtx(async () => res(200, {}), {
      querySelector: screenSelectors({}),
    });
    vm.runInContext(instrumented, ctx5, { filename: "index.js" });
    check("sem aba de sessao -> vazio", ctx5.window.__kpr.naTela() === "");
  }

  console.log("== readSession: estado real da sessao da tela ==");
  {
    const { db, fetchImpl } = fakeServer({
      active: { ses_A: { type: "running" }, ses_B: { type: "running" } },
      sessions: {
        ses_A: {
          id: "ses_A",
          title: "Plugin de progresso",
          time: { created: 1, updated: Date.now(), busy: Date.now() },
        },
      },
      messages: {
        ses_A: [
          {
            id: "msg_1",
            type: "assistant",
            time: { created: Date.now(), firstToken: Date.now(), streamed: Date.now() },
            content: [
              { type: "reasoning" },
              { type: "tool", name: "shell", state: { status: "running", input: { command: "node x" } } },
            ],
          },
        ],
      },
    });
    const ctx = makeCtx(fetchImpl, {
      querySelector: screenSelectors({
        [SEL_TAB]: tabFor("/server/sidecar/session/ses_A"),
      }),
    });
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    const k = ctx.window.__kpr;
    await k.readSession(true);
    const s = k.state.session;
    check("tela em ses_A rodando -> running true", s.running === true, JSON.stringify({ running: s.running, err: s.error }));
    check("known true quando a API respondeu", s.known === true);
    check("titulo vem de /api/session/{id}", s.title === "Plugin de progresso", "title=" + s.title);
    check("lista active traz as duas sessoes rodando", s.active.join(",") === "ses_A,ses_B", "active=" + s.active.join(","));
    check("ultima mensagem: sem completed", s.msg && s.msg.completed === false, JSON.stringify(s.msg));
    check("tool em andamento identificada", s.msg && s.msg.activity === "shell", "activity=" + (s.msg && s.msg.activity));
    check("sem erro", !s.error, "err=" + s.error);

    // falha transitoria depois de conhecer a sessao: mantem o ultimo estado
    db.failActive = true;
    await k.readSession(true);
    check(
      "falha transitoria mantem known/running e marca stale",
      s.known === true && s.running === true && s.stale === true,
      JSON.stringify({ known: s.known, running: s.running, stale: s.stale, err: s.error })
    );
    let eTmp = k.refreshEff(true);
    check("falha transitoria nao vira idle", eTmp.working === true && eTmp.src === "session", JSON.stringify(eTmp));
    db.failActive = false;
    await k.readSession(true);
    check(
      "leitura boa seguinte limpa stale/erro",
      s.stale === false && s.error === "" && s.running === true,
      JSON.stringify({ stale: s.stale, err: s.error, running: s.running })
    );

    // 404 na sessao = ela sumiu do servidor: para de contar como rodando
    db.failActive = false;
    delete db.sessions.ses_A;
    await k.readSession(true);
    check("404 da sessao encerra o estado rodando", s.running === false && s.known === true, JSON.stringify({ running: s.running, known: s.known, err: s.error }));
    db.sessions.ses_A = {
      id: "ses_A",
      title: "Plugin de progresso",
      time: { created: 1, updated: Date.now(), busy: Date.now() },
    };
    await k.readSession(true);

    // a MESMA sessao no active mas a tela mostra ses_B, que NAO esta rodando:
    // nao pode confundir com a ses_A.
    const { fetchImpl: fetchB } = fakeServer({
      active: { ses_A: { type: "running" } },
      sessions: {
        ses_B: {
          id: "ses_B",
          title: "Painel de vendas",
          time: { created: 1, updated: Date.now(), idle: Date.now(), busy: Date.now() - 5000 },
        },
      },
      progress: {
        percent: 40,
        task: "outra sessao",
        label: "",
        updated: new Date().toISOString(),
        sessionId: "ses_A",
        steps: [],
      },
    });
    const ctxB = makeCtx(fetchB, {
      querySelector: screenSelectors({
        [SEL_TAB]: tabFor("/server/sidecar/session/ses_B"),
      }),
    });
    vm.runInContext(instrumented, ctxB, { filename: "index.js" });
    const kB = ctxB.window.__kpr;
    await kB.readSession(true);
    await kB.readProgress();
    const eB = kB.refreshEff(true);
    check("tela em ses_B idle (ses_A rodando nao conta)", kB.state.session.running === false);
    check("progress.json de ses_A nao vaza para ses_B", eB.working === false && eB.pct === null, JSON.stringify(eB));
  }

  console.log("== refreshEff: prioridade sessao > arquivo > fallback DOM ==");
  {
    // rodando sem progresso -> Trabalhando (pct null, src session)
    const { db, fetchImpl } = fakeServer({
      active: { ses_A: { type: "running" } },
      sessions: { ses_A: { id: "ses_A", title: "Plugin", time: { updated: Date.now() } } },
      messages: {
        ses_A: [
          {
            id: "msg_2",
            type: "assistant",
            time: { created: Date.now() },
            content: [{ type: "tool", name: "shell", state: { status: "running" } }],
          },
        ],
      },
    });
    const ctx = makeCtx(fetchImpl, {
      querySelector: screenSelectors({
        [SEL_TAB]: tabFor("/server/sidecar/session/ses_A"),
      }),
    });
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    const k = ctx.window.__kpr;
    await k.readSession(true);
    await k.readProgress();
    let e = k.refreshEff(true);
    check("rodando sem pct -> working true pct null", e.working === true && e.pct === null, JSON.stringify(e));
    check("fonte e a sessao", e.src === "session", "src=" + e.src);

    db.progress = {
      percent: 40,
      task: "build",
      label: "",
      updated: new Date().toISOString(),
      sessionId: "ses_A",
      steps: [],
    };
    await k.readProgress();
    e = k.refreshEff(true);
    check("arquivo da mesma sessao -> pct 40 file", e.working === true && e.pct === 40 && e.src === "file", JSON.stringify(e));

    db.progress.sessionId = "ses_B";
    await k.readProgress();
    e = k.refreshEff(true);
    check("arquivo de outra sessao e ignorado", e.working === true && e.pct === null && e.src === "session", JSON.stringify(e));

    db.progress.sessionId = "";
    delete db.active.ses_A;
    await k.readSession(true);
    await k.readProgress();
    e = k.refreshEff(true);
    check("sessao parada mas arquivo recente sem sessionId -> file", e.working === true && e.pct === 40 && e.src === "file", JSON.stringify(e));

    db.progress.sessionId = "ses_B";
    await k.readProgress();
    e = k.refreshEff(true);
    check("sessao parada e arquivo de outra sessao -> ocioso", e.working === false && e.pct === null, JSON.stringify(e));
  }

  console.log("== refreshEff: % do checklist do app quando o progress.json nao da numero ==");
  {
    // sessao rodando pela API, progress.json ausente (404) e o widget de
    // tarefas do app mostrando "3 / 4" -> 75% via checklist
    const chip = mkEl("div");
    chip.textContent = "Tarefas 3 / 4";
    const { fetchImpl } = fakeServer({
      active: { ses_A: { type: "running" } },
      sessions: { ses_A: { id: "ses_A", title: "Plugin", time: { updated: Date.now() } } },
      fsMode: "notfound",
    });
    const ctx = makeCtx(fetchImpl, {
      querySelector: screenSelectors({
        [SEL_TAB]: tabFor("/server/sidecar/session/ses_A"),
        "[data-kore-progress]": chip,
      }),
    });
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    const k = ctx.window.__kpr;
    await k.readSession(true);
    await k.readProgress();
    const e = k.refreshEff(true);
    check("rodando sem arquivo -> pct 75 do checklist", e.working === true && e.pct === 75, JSON.stringify(e));
    check("fonte e o checklist", e.src === "checklist", "src=" + e.src);
    check("404 do arquivo nao derruba o estado", k.state.status === "empty", "status=" + k.state.status);

    // formato "3 de 4" (i18n session.todo.label)
    const chip2 = mkEl("div");
    chip2.textContent = "3 de 4";
    const ctx2 = makeCtx(fetchImpl, {
      querySelector: screenSelectors({
        [SEL_TAB]: tabFor("/server/sidecar/session/ses_A"),
        "[data-kore-progress]": chip2,
      }),
    });
    vm.runInContext(instrumented, ctx2, { filename: "index.js" });
    const k2 = ctx2.window.__kpr;
    await k2.readSession(true);
    await k2.readProgress();
    const e2 = k2.refreshEff(true);
    check("formato '3 de 4' -> 75", e2.pct === 75 && e2.src === "checklist", JSON.stringify(e2));

    // elementos separados: .kore-check = 3, .kore-total = 4
    const ck = mkEl("span");
    ck.textContent = "3";
    const tt = mkEl("span");
    tt.textContent = "4";
    const ctx3 = makeCtx(fetchImpl, {
      querySelector: screenSelectors({
        [SEL_TAB]: tabFor("/server/sidecar/session/ses_A"),
        "[data-kore-progress] .kore-check": ck,
        "[data-kore-progress] .kore-total": tt,
      }),
    });
    vm.runInContext(instrumented, ctx3, { filename: "index.js" });
    const k3 = ctx3.window.__kpr;
    await k3.readSession(true);
    await k3.readProgress();
    const e3 = k3.refreshEff(true);
    check("check/total separados -> 75", e3.pct === 75 && e3.src === "checklist", JSON.stringify(e3));

    // sem rotulo "X / Y": conta os passos [data-kore-step] (2 done de 4)
    const mkStep = (mark) => {
      const el = mkEl("div");
      el.setAttribute("data-kore-step", mark);
      return el;
    };
    const stepList = [mkStep("done"), mkStep("done"), mkStep("active"), mkStep("pending")];
    const ctx4 = makeCtx(fetchImpl, {
      querySelector: screenSelectors({
        [SEL_TAB]: tabFor("/server/sidecar/session/ses_A"),
      }),
      querySelectorAll: (sel) => (sel === "[data-kore-step]" ? stepList : []),
    });
    vm.runInContext(instrumented, ctx4, { filename: "index.js" });
    const k4 = ctx4.window.__kpr;
    await k4.readSession(true);
    await k4.readProgress();
    const e4 = k4.refreshEff(true);
    check("contagem de passos 2/4 -> 50", e4.pct === 50 && e4.src === "checklist", JSON.stringify(e4));

    // sem checklist nenhum -> continua "Trabalhando" sem numero (src session)
    const ctx5 = makeCtx(fetchImpl, {
      querySelector: screenSelectors({
        [SEL_TAB]: tabFor("/server/sidecar/session/ses_A"),
      }),
    });
    vm.runInContext(instrumented, ctx5, { filename: "index.js" });
    const k5 = ctx5.window.__kpr;
    await k5.readSession(true);
    await k5.readProgress();
    const e5 = k5.refreshEff(true);
    check("sem checklist -> session sem pct", e5.working === true && e5.pct === null && e5.src === "session", JSON.stringify(e5));

    // progress.json recente e compativel vence o checklist (prioridade)
    const { fetchImpl: fetchOk } = fakeServer({
      active: { ses_A: { type: "running" } },
      sessions: { ses_A: { id: "ses_A", title: "Plugin", time: { updated: Date.now() } } },
      progress: { percent: 40, task: "build", label: "", updated: new Date().toISOString(), sessionId: "ses_A", steps: [] },
    });
    const ctx6 = makeCtx(fetchOk, {
      querySelector: screenSelectors({
        [SEL_TAB]: tabFor("/server/sidecar/session/ses_A"),
        "[data-kore-progress]": chip,
      }),
    });
    vm.runInContext(instrumented, ctx6, { filename: "index.js" });
    const k6 = ctx6.window.__kpr;
    await k6.readSession(true);
    await k6.readProgress();
    const e6 = k6.refreshEff(true);
    check("arquivo com % vence o checklist", e6.pct === 40 && e6.src === "file", JSON.stringify(e6));
  }

  console.log("== refreshEff: falha de API cai no fallback DOM, nao em idle por engano ==");
  {
    // DOM com o pill de status do proprio app; API de sessao falha
    const leaf = mkEl("div");
    leaf.textContent = "Trabalhando";
    leaf.className = "timeline-status";
    const pill = mkEl("div");
    pill.textContent = "Trabalhando";
    const { fetchImpl } = fakeServer({ failActive: true });
    const ctx = makeCtx(fetchImpl, {
      querySelector: screenSelectors({
        [SEL_TAB]: tabFor("/server/sidecar/session/ses_A"),
        '[data-component="session-working"]': pill,
      }),
      querySelectorAll: (sel) => (sel === "*" ? [leaf] : []),
    });
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    const k = ctx.window.__kpr;
    await k.readSession(true);
    await k.readProgress();
    const e = k.refreshEff(true);
    check("erro de rede na API -> known false com erro", k.state.session.known === false && /ECONNREFUSED|falha/i.test(k.state.session.error || k.state.session.error === "ECONNREFUSED") === true || k.state.session.error.length > 0, "err=" + k.state.session.error);
    check("fallback DOM detecta trabalhando", e.working === true && e.src === "dom", JSON.stringify(e));
  }

  console.log("== readProgress: 404 FileNotFoundError x 404 de rota x 401 x rede ==");
  {
    let ctx = makeCtx(fakeServer({ fsMode: "notfound" }).fetchImpl);
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    await ctx.window.__kpr.readProgress();
    check("404 FileNotFoundError -> empty", ctx.window.__kpr.state.status === "empty", "got=" + ctx.window.__kpr.state.status);

    ctx = makeCtx(
      serverFetch((u) => (u.indexOf("/api/fs/read/") !== -1 ? res(404, { message: "not found" }) : undefined))
    );
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    await ctx.window.__kpr.readProgress();
    check("404 sem FileNotFoundError -> auth (recusa)", ctx.window.__kpr.state.status === "auth", "got=" + ctx.window.__kpr.state.status);

    ctx = makeCtx(fakeServer({ fsMode: "unauthorized" }).fetchImpl);
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    await ctx.window.__kpr.readProgress();
    check("401 -> auth", ctx.window.__kpr.state.status === "auth", "got=" + ctx.window.__kpr.state.status);

    ctx = makeCtx(fakeServer({ fsMode: "netfail" }).fetchImpl);
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    await ctx.window.__kpr.readProgress();
    check("rede caida -> error", ctx.window.__kpr.state.status === "error", "got=" + ctx.window.__kpr.state.status);
    check("mensagem cita a rede", /rede/i.test(ctx.window.__kpr.state.message), "msg=" + ctx.window.__kpr.state.message);

    ctx = makeCtx(fakeServer({}).fetchImpl);
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    await ctx.window.__kpr.readProgress();
    check("200 -> ok com percent", ctx.window.__kpr.state.status === "ok" && ctx.window.__kpr.state.data.percent === 0);
  }

  console.log("== interpret / clamp / eta ==");
  {
    const ctx = makeCtx(serverFetch(() => undefined));
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    const k = ctx.window.__kpr;
    const p = k.interpret({
      percent: 95,
      task: "t",
      label: "l",
      updated: "2027-01-01T00:00:00Z",
      sessionId: "ses_A",
      steps: [{ name: "a", percent: 50 }],
    });
    check("interpret passa percent 95", p.percent === 95, "got=" + p.percent);
    check("interpret preserva sessionId", p.sessionId === "ses_A", "got=" + p.sessionId);
    check("interpret aceita steps[]", Array.isArray(p.steps) && p.steps.length === 1);
    check("clamp 150 vira 100", k.clampPercent(150) === 100);
    check("clamp 'abc' vira 0", k.clampPercent("abc") === 0);
    check("clamp -5 vira 0", k.clampPercent(-5) === 0);
    let threw = false;
    try {
      k.interpret("{nao json");
    } catch (e) {
      threw = true;
    }
    check("interpret rejeita JSON invalido", threw);
  }

  console.log("== HUD: sessao, slot unico e estados ==");
  {
    // fora de sessao -> slot escondido
    const ctx = makeCtx(serverFetch(() => undefined), { querySelector: screenSelectors({}) });
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    const k = ctx.window.__kpr;
    k.paintHud();
    const hud1 = ctx.document.body.children[ctx.document.body.children.length - 1];
    check("fora de sessao -> HUD escondido", hud1 && hud1.style.display === "none", "display=" + (hud1 && hud1.style.display));

    // sessao parada -> mensagem exata, sem barra
    const { db, fetchImpl } = fakeServer({
      active: {},
      sessions: { ses_A: { id: "ses_A", title: "Plugin", time: { updated: Date.now(), idle: Date.now() } } },
    });
    const ctx2 = makeCtx(fetchImpl, {
      querySelector: screenSelectors({
        [SEL_TAB]: tabFor("/server/sidecar/session/ses_A"),
      }),
    });
    vm.runInContext(instrumented, ctx2, { filename: "index.js" });
    const k2 = ctx2.window.__kpr;
    await k2.readSession(true);
    await k2.readProgress();
    k2.refreshEff(true);
    k2.paintHud();
    const hud2 = ctx2.document.body.children[ctx2.document.body.children.length - 1];
    check("em sessao -> HUD visivel", hud2 && hud2.style.display === "", "display=" + (hud2 && hud2.style.display));
    check("ocioso -> mensagem exata", hud2 && hud2.textContent === "Nada sendo produzido.", "txt=" + (hud2 && hud2.textContent));
    check("ocioso -> nenhuma barra no slot", hud2 && String(hud2.innerHTML).indexOf("kpr-hud-track") === -1, "html=" + (hud2 && hud2.innerHTML));
    check("atributo data-session", hud2 && hud2.attrs["data-session"] === "ses_A", "attrs=" + JSON.stringify(hud2 && hud2.attrs));
    check("ocioso -> botao anexado ao HUD", !!(k2.hudBtn && hud2.children.indexOf(k2.hudBtn) !== -1));
    check("botao sem texto proprio (textContent do slot exato)", k2.hudBtn && k2.hudBtn.textContent === "", "txt=" + (k2.hudBtn && k2.hudBtn.textContent));
    k2.paintHud();
    k2.paintHud();
    check("repaint ocioso nao apaga o botao", hud2.children.filter((c) => c === k2.hudBtn).length === 1, "n=" + hud2.children.length);

    // a sessao da tela comeca a rodar -> barra "Trabalhando" no mesmo slot
    db.active = { ses_A: { type: "running" } };
    db.messages.ses_A = [
      {
        id: "msg_3",
        type: "assistant",
        time: { created: Date.now() },
        content: [{ type: "tool", name: "shell", state: { status: "running" } }],
      },
    ];
    await k2.readSession(true);
    k2.refreshEff(true);
    k2.paintHud();
    check("trabalhando sem pct -> barra ocupa o slot", String(hud2.innerHTML).indexOf("kpr-hud-track") !== -1, "html=" + hud2.innerHTML);
    check("trabalhando -> mensagem some", String(hud2.textContent).indexOf("Nada sendo produzido.") === -1, "txt=" + hud2.textContent);
    check("atributo data-src=session", hud2.attrs["data-src"] === "session", "src=" + hud2.attrs["data-src"]);
    check("atributo data-live=1", hud2.attrs["data-live"] === "1");
    check("barra -> botao reanexado uma vez", hud2.children.filter((c) => c === k2.hudBtn).length === 1, "n=" + hud2.children.length);

    // com progresso da mesma sessao -> pct
    db.progress = {
      percent: 40,
      task: "build",
      label: "",
      updated: new Date().toISOString(),
      sessionId: "ses_A",
      steps: [],
    };
    await k2.readProgress();
    k2.refreshEff(true);
    k2.paintHud();
    check("com progresso -> data-src=file", hud2.attrs["data-src"] === "file", "src=" + hud2.attrs["data-src"]);

    // rascunho: em sessao (HUD visivel), sem producao
    const ctxD = makeCtx(fetchImpl, {
      querySelector: screenSelectors({
        [SEL_TAB]: tabFor("/server/sidecar/draft"),
      }),
    });
    vm.runInContext(instrumented, ctxD, { filename: "index.js" });
    const kD = ctxD.window.__kpr;
    await kD.readSession(true);
    kD.paintHud();
    const hudD = ctxD.document.body.children[ctxD.document.body.children.length - 1];
    check("rascunho -> HUD visivel idle", hudD.style.display === "" && hudD.textContent === "Nada sendo produzido.", "disp=" + hudD.style.display + " txt=" + hudD.textContent);
  }

  console.log("== refreshEff: janela de producao do progress.json ==");
  {
    const ctx = makeCtx(serverFetch(() => undefined));
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    const k = ctx.window.__kpr;
    let e = k.refreshEff(true);
    check("sem dado e sem sessao -> ocioso", e.working === false && e.pct === null, JSON.stringify(e));
    k.state.status = "ok";
    k.state.data = { percent: 0, task: "", label: "", updated: new Date().toISOString(), sessionId: "", steps: [] };
    e = k.refreshEff(true);
    check("percent 0 sem task -> ocioso", e.working === false, JSON.stringify(e));
    k.state.data = { percent: 40, task: "build", label: "", updated: new Date().toISOString(), sessionId: "", steps: [] };
    e = k.refreshEff(true);
    check("percent 40 com task -> trabalhando 40", e.working === true && e.pct === 40, JSON.stringify(e));
    k.state.data = { percent: 60, task: "x", label: "", updated: new Date(Date.now() - 120000).toISOString(), sessionId: "", steps: [] };
    e = k.refreshEff(true);
    check("arquivo de 2min atras ainda conta como producao", e.working === true && e.pct === 60, JSON.stringify(e));
    k.state.data = { percent: 60, task: "x", label: "", updated: new Date(Date.now() - 700000).toISOString(), sessionId: "", steps: [] };
    e = k.refreshEff(true);
    check("arquivo de 11min atras vira ociosidade", e.working === false, JSON.stringify(e));
    k.state.data = { percent: 100, task: "x", label: "", updated: new Date().toISOString(), sessionId: "", steps: [] };
    e = k.refreshEff(true);
    check("100% recente ainda mostra a barra", e.working === true && e.pct === 100, JSON.stringify(e));
  }

  console.log("== botao de atualizar / diagnostico ==");
  {
    const leaf = mkEl("div");
    leaf.textContent = "Trabalhando";
    leaf.className = "timeline-status";
    const { db, fetchImpl } = fakeServer({
      active: { ses_A: { type: "running" } },
      sessions: { ses_A: { id: "ses_A", title: "Plugin", time: { updated: Date.now() } } },
      messages: {
        ses_A: [
          {
            id: "msg_9",
            type: "assistant",
            time: { created: Date.now() },
            content: [{ type: "tool", name: "shell", state: { status: "running" } }],
          },
        ],
      },
      progress: { percent: 72, task: "build", label: "", updated: new Date().toISOString(), steps: [] },
    });
    const ctx = makeCtx(fetchImpl, {
      querySelector: screenSelectors({
        [SEL_TAB]: tabFor("/server/sidecar/session/ses_A"),
      }),
      querySelectorAll: (sel) => (sel === "*" ? [leaf] : []),
    });
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    const k = ctx.window.__kpr;
    await k.readSession(true);
    await k.readProgress();
    k.refreshEff(true);
    k.paintHud();
    const hud = ctx.document.body.children[ctx.document.body.children.length - 1];
    check("HUD ganha botao de atualizar", !!(k.hudBtn && k.hudBtn.attrs["data-kpr"] === "hud-refresh"), "attrs=" + JSON.stringify(k.hudBtn && k.hudBtn.attrs));
    check("botao com aria-label Atualizar", !!(k.hudBtn && k.hudBtn.getAttribute("aria-label") === "Atualizar"));
    check("botao anexado ao HUD", !!(k.hudBtn && hud.children.indexOf(k.hudBtn) !== -1));

    // muda o progresso no servidor: sem clicar, o cache de 300ms ainda segura
    db.progress = { percent: 5, task: "build", label: "", updated: new Date().toISOString(), steps: [] };
    check("sem atualizar o cache segura a % antiga", k.refreshEff().pct === 72, "pct=" + k.refreshEff().pct);

    let stopped = false;
    const click = k.hudBtn.listeners.click && k.hudBtn.listeners.click[0];
    check("botao tem handler de click", typeof click === "function");
    const rep = await click({ stopPropagation: () => (stopped = true) });
    check("click impede a abertura do painel", stopped === true);
    check("click refaz a leitura", k.refreshEff().pct === 5, "pct=" + k.refreshEff().pct);
    check("relatorio ve o gate de sessao", rep && rep.gate === true, JSON.stringify(rep && rep.gate));
    check("relatorio diz a sessao da tela", rep && rep.sessionId === "ses_A", JSON.stringify(rep && rep.sessionId));
    check("relatorio diz que a sessao esta rodando", rep && rep.session && rep.session.running === true, JSON.stringify(rep && rep.session));
    check("relatorio traz titulo da sessao", rep && rep.session && rep.session.title === "Plugin", JSON.stringify(rep && rep.session));
    check("relatorio traz a ultima mensagem/tool", rep && rep.session && rep.session.msg && rep.session.msg.activity === "shell", JSON.stringify(rep && rep.session && rep.session.msg));
    check("relatorio nomeia o rotulo DOM", rep && Array.isArray(rep.text) && rep.text.length === 1 && rep.text[0].text === "Trabalhando", JSON.stringify(rep && rep.text));
    check("relatorio diz que nenhum detector de atributo casou", rep && rep.hit === null, "hit=" + (rep && rep.hit));
    check("relatorio traz o eff recalculado", rep && rep.eff && rep.eff.working === true && rep.eff.pct === 5, JSON.stringify(rep && rep.eff));
    check("cache do eff recolocado apos o clique", k.effAt > 0, "effAt=" + k.effAt);
  }

  console.log("");
  console.log("RESULTADO: " + pass + " PASS / " + fail + " FAIL");
  if (failures.length) {
    console.log("falhas:");
    for (const f of failures) console.log("  - " + f);
  }
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("HARNESS QUEBROU:", e);
  process.exit(1);
});
