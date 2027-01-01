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
  "window.__kpr = { api, basicFromApiBase, interpret, clampPercent, etaText, rateFromSamples, dataPath, state, readProgress, readSession, readLastMessage, readHistory, syncTurn, naTela, inSession, producing, fileMatchesSession, checklistPct, isThinking, scanThinking, thinkAvgText, estimatePct, refreshEff, paintHud, ensureBase, hardRefresh, diagnose, scanWorking, workingTextHits, get eff() { return eff; }, set eff(v) { eff = v; }, get effAt() { return effAt; }, set effAt(v) { effAt = v; }, get workingCacheAt() { return workingCacheAt; }, get workingHit() { return workingHit; }, get hudBtn() { return hudBtn; }, get hudMode() { return hudMode; }, get shownPct() { return shownPct; }, get thinkHit() { return thinkHit; } };" +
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

// Mensagem assistant de um turno ja produzindo (firstToken emitido + tool
// rodando): nao conta como "Pensando".
function workMsg(id, created = Date.now()) {
  return {
    id,
    type: "assistant",
    time: { created, firstToken: created + 9000, streamed: created + 10000 },
    content: [{ type: "tool", name: "shell", state: { status: "running" } }],
  };
}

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
    const msgMatch = /\/api\/session\/([^/]+)\/message\?([^#]*)/.exec(u);
    if (msgMatch) {
      const id = decodeURIComponent(msgMatch[1]);
      const q = msgMatch[2] || "";
      const type = /(?:^|&)type=([a-z]+)/.exec(q);
      let list = (db.messages[id] || []).slice();
      // a API real filtra por type e devolve order=desc (mais nova primeiro)
      if (type) list = list.filter((m) => m && m.type === type[1]);
      if (/order=desc/.test(q)) list.sort((a, b) => ((b.time && b.time.created) || 0) - ((a.time && a.time.created) || 0));
      else list.sort((a, b) => ((a.time && a.time.created) || 0) - ((b.time && b.time.created) || 0));
      return res(200, { data: list });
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
    check(
      "ses_B com turno encerrado -> 100% Concluido; progress.json de ses_A nao vaza",
      eB.working === true && eB.pct === 100 && eB.src === "done",
      JSON.stringify(eB)
    );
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
    check(
      "arquivo de outra sessao nao conta; piso de 40 mantido (barra nao recua)",
      e.working === true && e.pct === 40 && e.src === "session",
      JSON.stringify(e)
    );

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

  console.log("== checklist do app: parsing e % so depois de mudar no turno ==");
  {
    // sessao rodando pela API, progress.json ausente (404) e o widget de
    // tarefas do app mostrando "3 / 4" -> 75% de parsing; a primeira leitura
    // no turno vira a BASE e nao o progresso (o widget pode estar herdado do
    // turno anterior); so a mudanca depois da base vira %.
    const chip = mkEl("div");
    chip.textContent = "Tarefas 3 / 4";
    const { fetchImpl } = fakeServer({
      active: { ses_A: { type: "running" } },
      sessions: { ses_A: { id: "ses_A", title: "Plugin", time: { updated: Date.now() } } },
      messages: { ses_A: [workMsg("msg_w")] },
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
    check("checklistPct 'Tarefas 3 / 4' = 75", k.checklistPct() === 75, "got=" + k.checklistPct());
    let e = k.refreshEff(true);
    check(
      "primeira leitura do checklist no turno e base, nao progresso",
      e.src !== "checklist" && e.pct !== 75 && e.working === true,
      JSON.stringify(e)
    );
    check("404 do arquivo nao derruba o estado", k.state.status === "empty", "status=" + k.state.status);
    chip.textContent = "Tarefas 4 / 5";
    e = k.refreshEff(true);
    check("checklist que mudou no turno -> 80% checklist", e.pct === 80 && e.src === "checklist", JSON.stringify(e));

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
    check("formato '3 de 4' -> 75", ctx2.window.__kpr.checklistPct() === 75, "got=" + ctx2.window.__kpr.checklistPct());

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
    check("check/total separados -> 75", ctx3.window.__kpr.checklistPct() === 75, "got=" + ctx3.window.__kpr.checklistPct());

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
    check("contagem de passos 2/4 -> 50", ctx4.window.__kpr.checklistPct() === 50, "got=" + ctx4.window.__kpr.checklistPct());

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

    // progress.json recente e compativel vence o checklist alterado no turno
    const chip6 = mkEl("div");
    chip6.textContent = "Tarefas 3 / 4";
    const { fetchImpl: fetchOk } = fakeServer({
      active: { ses_A: { type: "running" } },
      sessions: { ses_A: { id: "ses_A", title: "Plugin", time: { updated: Date.now() } } },
      messages: { ses_A: [workMsg("msg_w")] },
      progress: { percent: 40, task: "build", label: "", updated: new Date().toISOString(), sessionId: "ses_A", steps: [] },
    });
    const ctx6 = makeCtx(fetchOk, {
      querySelector: screenSelectors({
        [SEL_TAB]: tabFor("/server/sidecar/session/ses_A"),
        "[data-kore-progress]": chip6,
      }),
    });
    vm.runInContext(instrumented, ctx6, { filename: "index.js" });
    const k6 = ctx6.window.__kpr;
    await k6.readSession(true);
    await k6.readProgress();
    k6.refreshEff(true); // grava a base 75
    chip6.textContent = "Tarefas 5 / 5";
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
    check("HUD sem listener de clique (painel removido)", !hud2.listeners.click || hud2.listeners.click.length === 0, "listeners=" + JSON.stringify(Object.keys(hud2.listeners)));
    check("HUD sem title de painel", !hud2.title, "title=" + hud2.title);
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
    db.progress = { percent: 80, task: "build", label: "", updated: new Date().toISOString(), steps: [] };
    check("sem atualizar o cache segura a % antiga", k.refreshEff().pct === 72, "pct=" + k.refreshEff().pct);

    let stopped = false;
    const click = k.hudBtn.listeners.click && k.hudBtn.listeners.click[0];
    check("botao tem handler de click", typeof click === "function");
    const rep = await click({ stopPropagation: () => (stopped = true) });
    check("click do botao para a propagacao", stopped === true);
    check("click refaz a leitura", k.refreshEff().pct === 80, "pct=" + k.refreshEff().pct);
    check("relatorio ve o gate de sessao", rep && rep.gate === true, JSON.stringify(rep && rep.gate));
    check("relatorio diz a sessao da tela", rep && rep.sessionId === "ses_A", JSON.stringify(rep && rep.sessionId));
    check("relatorio diz que a sessao esta rodando", rep && rep.session && rep.session.running === true, JSON.stringify(rep && rep.session));
    check("relatorio traz titulo da sessao", rep && rep.session && rep.session.title === "Plugin", JSON.stringify(rep && rep.session));
    check("relatorio traz a ultima mensagem/tool", rep && rep.session && rep.session.msg && rep.session.msg.activity === "shell", JSON.stringify(rep && rep.session && rep.session.msg));
    check("relatorio nomeia o rotulo DOM", rep && Array.isArray(rep.text) && rep.text.length === 1 && rep.text[0].text === "Trabalhando", JSON.stringify(rep && rep.text));
    check("relatorio diz que nenhum detector de atributo casou", rep && rep.hit === null, "hit=" + (rep && rep.hit));
    check("relatorio traz o eff recalculado", rep && rep.eff && rep.eff.working === true && rep.eff.pct === 80, JSON.stringify(rep && rep.eff));
    check("cache do eff recolocado apos o clique", k.effAt > 0, "effAt=" + k.effAt);
  }

  console.log("== ciclo por turno: historico -> %, novo pedido reseta, fim -> Concluido ==");
  {
    const now = Date.now();
    const T0 = now - 15000; // turno atual comecou ha 15s
    const U1 = T0 - 150000;
    const U2 = T0 - 60000;
    const user = [
      { id: "u1", type: "user", time: { created: U1 } },
      { id: "u2", type: "user", time: { created: U2 } },
      { id: "u3", type: "user", time: { created: T0 } },
    ];
    const asst = [];
    // turno 1: 4 passos, do inicio U1 ate U1+60s
    for (let i = 0; i < 4; i++) {
      const c = U1 + [10000, 20000, 40000, 55000][i];
      asst.push({
        id: "a1_" + i,
        type: "assistant",
        time: { created: c, firstToken: c + 9000, streamed: c + 8000, completed: c + 5000 },
        content: [{ type: "text", text: "ok" }],
      });
    }
    // turno 2: 2 passos, do inicio U2 ate U2+30s
    for (let i = 0; i < 2; i++) {
      const c = U2 + [5000, 20000][i];
      asst.push({
        id: "a2_" + i,
        type: "assistant",
        time: { created: c, firstToken: c + 9000, streamed: c + 7000, completed: c + 10000 },
        content: [{ type: "text", text: "ok" }],
      });
    }
    // turno atual: 1 passo produzido
    asst.push(workMsg("a3_0", T0 + 4000));
    const { db, fetchImpl } = fakeServer({
      active: { ses_A: { type: "running" } },
      sessions: { ses_A: { id: "ses_A", title: "Ciclo", time: { created: U1, updated: now, busy: T0 } } },
      messages: { ses_A: [...user, ...asst] },
      fsMode: "notfound",
    });
    const ctx = makeCtx(fetchImpl, {
      querySelector: screenSelectors({ [SEL_TAB]: tabFor("/server/sidecar/session/ses_A") }),
    });
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    const k = ctx.window.__kpr;
    await k.readSession(true);
    const s = k.state.session;
    check("historico: mediana da duracao dos turnos = 45s", s.stats.avgTurnMs === 45000, JSON.stringify(s.stats));
    check("historico: mediana de passos = 3", s.stats.avgSteps === 3, JSON.stringify(s.stats));
    check("historico: 2 turnos concluidos contados", s.stats.turns === 2, JSON.stringify(s.stats));
    check("historico: tempo medio de pensamento = 9s", s.thinkAvg === 9000, "thinkAvg=" + s.thinkAvg);
    check("turno atual registra 1 passo", s.turn && s.turn.steps === 1, JSON.stringify(s.turn && s.turn.steps));
    let e = k.refreshEff(true);
    check(
      "turno rodando com historico -> estimativa por tempo+passos",
      e.working === true && e.thinking === false && e.src === "session" && e.pct >= 28 && e.pct <= 38,
      JSON.stringify(e)
    );
    check("estimativa nunca chega a 100 rodando", e.pct < 95, "pct=" + e.pct);

    // novo pedido: time.busy muda e chega mensagem do novo turno
    const T1 = Date.now() - 500;
    db.sessions.ses_A.time.busy = T1;
    db.messages.ses_A.push(workMsg("a4_0", T1 + 100));
    await k.readSession(true);
    e = k.refreshEff(true);
    check("novo pedido zera os passos do turno", s.turn && s.turn.key === T1 && s.turn.steps === 1, JSON.stringify({ key: s.turn && s.turn.key, T1: T1, steps: s.turn && s.turn.steps }));
    check("novo pedido reinicia a % (nao herda o pct antigo)", e.working === true && e.pct !== null && e.pct < 40, JSON.stringify(e));
    check("novo pedido zera o contador visual", k.shownPct === 0, "shownPct=" + k.shownPct);

    // fim do turno: idle > busy e outcome succeeded
    db.active = {};
    db.sessions.ses_A.time.idle = Date.now();
    db.sessions.ses_A.outcome = "succeeded";
    await k.readSession(true);
    e = k.refreshEff(true);
    check("turno encerrado -> 100% done", e.working === true && e.pct === 100 && e.src === "done", JSON.stringify(e));
    check("etaText(100) = Concluído", k.etaText(100) === "Concluído", "got=" + k.etaText(100));
    k.paintHud();
    const hud = ctx.document.body.children[ctx.document.body.children.length - 1];
    check("HUD do turno encerrado: barra em 100% com selo done", hud.attrs["data-src"] === "done" && hud.attrs["data-live"] === "1" && String(hud.innerHTML).indexOf("kpr-hud-track") !== -1, "attrs=" + JSON.stringify(hud.attrs));
    check("HUD do turno encerrado nao esta em Pensando", hud.attrs["data-thinking"] === "0", "thinking=" + hud.attrs["data-thinking"]);

    // turno encerrado com falha: nunca vira Concluido
    db.sessions.ses_A.outcome = "failed";
    await k.readSession(true);
    e = k.refreshEff(true);
    check("turno com outcome failed nao vira Concluido", !(e.src === "done" || e.pct === 100), JSON.stringify(e));
    check("turno failed sem arquivo -> ocioso", e.working === false && e.pct === null && e.src === "idle", JSON.stringify(e));
  }

  console.log("== Pensando: sem firstToken -> Pensando ~Xs; primeiro token volta para a barra ==");
  {
    const now = Date.now();
    const T0 = now - 3000;
    const U = T0 - 120000;
    const list = [
      { id: "u1", type: "user", time: { created: U } },
      {
        id: "a1",
        type: "assistant",
        time: { created: U + 1000, firstToken: U + 10000, streamed: U + 11000, completed: U + 20000 },
        content: [{ type: "text", text: "ok" }],
      },
      { id: "u2", type: "user", time: { created: T0 } },
      { id: "a2", type: "assistant", time: { created: T0 + 1000 }, content: [{ type: "reasoning", text: "..." }] },
    ];
    const { fetchImpl } = fakeServer({
      active: { ses_A: { type: "running" } },
      sessions: { ses_A: { id: "ses_A", title: "Pensando", time: { updated: now, busy: T0 } } },
      messages: { ses_A: list },
      fsMode: "notfound",
    });
    const ctx = makeCtx(fetchImpl, {
      querySelector: screenSelectors({ [SEL_TAB]: tabFor("/server/sidecar/session/ses_A") }),
    });
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    const k = ctx.window.__kpr;
    await k.readSession(true);
    const s = k.state.session;
    const e = k.refreshEff(true);
    check("mensagem do turno sem firstToken -> Pensando", e.working === true && e.thinking === true && e.src === "think" && e.pct === null, JSON.stringify(e));
    check("thinkAvg do historico = 9s", s.thinkAvg === 9000, "thinkAvg=" + s.thinkAvg);
    check("thinkAvgText = ~9s", k.thinkAvgText(s) === "~9s", "got=" + k.thinkAvgText(s));
    k.paintHud();
    const hud = ctx.document.body.children[ctx.document.body.children.length - 1];
    check("HUD Pensando: sem barra no slot", String(hud.innerHTML).indexOf("kpr-hud-track") === -1 && k.hudMode === "think", "mode=" + k.hudMode + " html=" + hud.innerHTML);
    check("HUD Pensando: data-thinking=1 e data-src=think", hud.attrs["data-thinking"] === "1" && hud.attrs["data-src"] === "think", JSON.stringify(hud.attrs));
    check("HUD Pensando: data-live=1", hud.attrs["data-live"] === "1");

    // primeiro token emitido -> sai do Pensando e volta para a barra
    list[3].time.firstToken = Date.now();
    await k.readSession(true);
    const e2 = k.refreshEff(true);
    check("com firstToken -> nao esta mais Pensando", e2.thinking === false, JSON.stringify(e2));
    check("com firstToken -> working true", e2.working === true, JSON.stringify(e2));

    // hint do DOM: rotulo da timeline com "Pensando"
    const ctxDom = makeCtx(fetchImpl, {
      querySelector: screenSelectors({ '[data-slot="timeline-status-label"]': (() => { const el = mkEl("span"); el.textContent = "Pensando"; return el; })() }),
    });
    vm.runInContext(instrumented, ctxDom, { filename: "index.js" });
    check("rotulo DOM 'Pensando' detectado", ctxDom.window.__kpr.scanThinking() === "timeline-thinking", "hit=" + ctxDom.window.__kpr.scanThinking());
  }

  console.log("== 100% do arquivo com o turno rodando segura em 99 ==");
  {
    const T0 = Date.now() - 5000;
    const { fetchImpl } = fakeServer({
      active: { ses_A: { type: "running" } },
      sessions: { ses_A: { id: "ses_A", title: "Quase", time: { updated: Date.now(), busy: T0 } } },
      messages: { ses_A: [workMsg("m1", T0 + 500)] },
      progress: { percent: 100, task: "build", label: "", updated: new Date().toISOString(), sessionId: "ses_A", steps: [] },
    });
    const ctx = makeCtx(fetchImpl, {
      querySelector: screenSelectors({ [SEL_TAB]: tabFor("/server/sidecar/session/ses_A") }),
    });
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    const k = ctx.window.__kpr;
    await k.readSession(true);
    await k.readProgress();
    const e = k.refreshEff(true);
    check("arquivo 100 rodando -> pct 99 src file", e.working === true && e.pct === 99 && e.src === "file", JSON.stringify(e));
    check("etaText(99) nunca e 'finalizando...'", k.etaText(99) !== "finalizando...", "got=" + k.etaText(99));
    // com historico da sessao, 99 rodando mostra tempo estimado
    k.state.session.stats.avgTurnMs = 120000;
    k.state.session.turn.startedAt = Date.now() - 10000;
    const eta = k.etaText(99);
    check("etaText(99 rodando) com historico = ~Xs", /^~\d/.test(eta), "got=" + eta);
    check("etaText(null) com historico = ~Xs", /^~\d/.test(k.etaText(null)), "got=" + k.etaText(null));
  }

  console.log("== arquivo herdado do turno anterior nao vira % do turno novo ==");
  {
    const T0 = Date.now();
    const oldUpdated = new Date(T0 - 5000).toISOString();
    const { db, fetchImpl } = fakeServer({
      active: { ses_A: { type: "running" } },
      sessions: { ses_A: { id: "ses_A", title: "Novo", time: { updated: T0, busy: T0 } } },
      messages: { ses_A: [workMsg("m1", T0 + 100)] },
      progress: { percent: 100, task: "turno anterior", label: "", updated: oldUpdated, sessionId: "ses_A", steps: [] },
    });
    const ctx = makeCtx(fetchImpl, {
      querySelector: screenSelectors({ [SEL_TAB]: tabFor("/server/sidecar/session/ses_A") }),
    });
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    const k = ctx.window.__kpr;
    await k.readSession(true);
    await k.readProgress();
    let e = k.refreshEff(true);
    check("arquivo 100 anterior a busy nao entra (nunca 99 no inicio)", e.src !== "file" && e.pct !== 99, JSON.stringify(e));
    // o agente grava o arquivo dele durante o turno: agora vale e segura em 99
    db.progress.percent = 30;
    db.progress.updated = new Date(T0 + 500).toISOString();
    await k.readProgress();
    e = k.refreshEff(true);
    check("arquivo novo gravado no turno vale (30)", e.pct === 30 && e.src === "file", JSON.stringify(e));
  }

  console.log("== checklist do app so vale quando muda desde o inicio do turno ==");
  {
    const chip = mkEl("div");
    chip.textContent = "Tarefas 3 / 4";
    const T0 = Date.now() - 2000;
    const { db, fetchImpl } = fakeServer({
      active: { ses_A: { type: "running" } },
      sessions: { ses_A: { id: "ses_A", title: "Checklist", time: { updated: Date.now(), busy: T0 } } },
      messages: { ses_A: [workMsg("m1", T0 + 200)] },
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
    let e = k.refreshEff(true);
    check(
      "primeira leitura do checklist no turno e base, nunca progresso (nao inicia em 75)",
      e.src !== "checklist" && e.pct !== 75,
      JSON.stringify(e)
    );

    // checklist mudou durante o turno -> agora vale
    chip.textContent = "Tarefas 4 / 5";
    e = k.refreshEff(true);
    check("checklist que mudou no turno -> 80% checklist", e.pct === 80 && e.src === "checklist", JSON.stringify(e));

    // novo turno com o MESMO checklist (nao mudou): nao pode herdar 80
    const T1 = Date.now() - 200;
    db.sessions.ses_A.time.busy = T1;
    db.messages.ses_A.push(workMsg("m2", T1 + 50));
    await k.readSession(true);
    e = k.refreshEff(true);
    check("checklist parado no novo turno nao vale como progresso", !(e.src === "checklist" && e.pct === 80), JSON.stringify(e));

    // checklist mudou de novo no turno -> vale
    chip.textContent = "Tarefas 5 / 6";
    e = k.refreshEff(true);
    check("checklist que mudou de novo -> 83% checklist", e.pct === 83 && e.src === "checklist", JSON.stringify(e));
  }

  console.log("== 1.3.2: sem painel, barra monotona no turno, ETA estavel ==");
  {
    // 1) sem painel/menu: nenhum vestigio no fonte nem no CSS
    const path = await import("node:path");
    const dir = path.dirname(file);
    const css = fs.readFileSync(path.join(dir, "style.css"), "utf8");
    check("index.js sem openPanel/closePanel", raw.indexOf("openPanel") === -1 && raw.indexOf("closePanel") === -1);
    check("index.js sem kpr-panel/kpr-backdrop", raw.indexOf("kpr-panel") === -1 && raw.indexOf("kpr-backdrop") === -1);
    check("style.css sem painel/backdrop", css.indexOf(".kpr-panel") === -1 && css.indexOf(".kpr-backdrop") === -1 && css.indexOf(".kpr-btn") === -1);

    // 2) barra nunca regride dentro do mesmo turno, mesmo com fonte menor
    const T0 = Date.now() - 10000;
    const { db, fetchImpl } = fakeServer({
      active: { ses_A: { type: "running" } },
      sessions: { ses_A: { id: "ses_A", title: "Monotona", time: { updated: Date.now(), busy: T0 } } },
      messages: { ses_A: [workMsg("m1", T0 + 500)] },
      progress: { percent: 30, task: "build", label: "", updated: new Date().toISOString(), sessionId: "ses_A", steps: [] },
    });
    const ctx = makeCtx(fetchImpl, {
      querySelector: screenSelectors({ [SEL_TAB]: tabFor("/server/sidecar/session/ses_A") }),
    });
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    const k = ctx.window.__kpr;
    await k.readSession(true);
    await k.readProgress();
    let e = k.refreshEff(true);
    check("turno com arquivo 30 -> 30", e.pct === 30 && e.src === "file", JSON.stringify(e));

    db.progress.percent = 12;
    db.progress.updated = new Date().toISOString();
    await k.readProgress();
    e = k.refreshEff(true);
    check("arquivo caiu para 12 -> barra segura em 30 (nao regride)", e.pct === 30, JSON.stringify(e));

    // checklist menor tambem nao puxa para tras
    k.state.session.turn.checklistBase = "90";
    k.state.session.turn.rateMs = 0;
    e = k.refreshEff(true);
    check("sem fonte maior -> pct nunca abaixo do piso 30", e.pct >= 30, JSON.stringify(e));

    db.progress.percent = 55;
    db.progress.updated = new Date().toISOString();
    await k.readProgress();
    e = k.refreshEff(true);
    check("arquivo subiu para 55 -> 55", e.pct === 55, JSON.stringify(e));

    db.progress.percent = 20;
    db.progress.updated = new Date().toISOString();
    await k.readProgress();
    e = k.refreshEff(true);
    check("arquivo caiu para 20 depois de 55 -> segura 55", e.pct === 55, JSON.stringify(e));

    // fim do turno -> 100 done; turno novo -> piso zerado
    db.progress.percent = 55;
    db.active = {};
    db.sessions.ses_A.time.idle = Date.now();
    db.sessions.ses_A.outcome = "succeeded";
    await k.readSession(true);
    await k.readProgress();
    e = k.refreshEff(true);
    check("fim do turno -> 100 done", e.pct === 100 && e.src === "done", JSON.stringify(e));

    const T1 = Date.now();
    db.progress.updated = new Date(T1 - 1000).toISOString(); // arquivo do turno anterior
    db.sessions.ses_A.time.busy = T1;
    db.active = { ses_A: { type: "running" } };
    db.sessions.ses_A.time.idle = 0;
    db.messages.ses_A.push(workMsg("m2", T1 + 100));
    await k.readSession(true);
    await k.readProgress();
    e = k.refreshEff(true);
    check("turno novo zera o piso (pct < 55)", e.pct !== null ? e.pct < 55 : true, JSON.stringify(e));

    // 3) ETA estavel: pct parado mantem o tempo; taxa pior nao salta pra cima
    const ctxE = makeCtx(serverFetch(() => undefined), { querySelector: screenSelectors({}) });
    vm.runInContext(instrumented, ctxE, { filename: "index.js" });
    const kE = ctxE.window.__kpr;
    kE.state.session.id = "ses_E";
    kE.state.session.known = true;
    kE.state.session.running = true;
    kE.state.session.turn = {
      key: 1,
      startedAt: Date.now(),
      steps: 0,
      ids: {},
      ended: false,
      fresh: true,
      checklistBase: "1",
      fileBaseAt: 0,
      floorPct: 0,
      rateMs: 5000,
      histMs: 0,
    };
    kE.state.session.stats = { avgTurnMs: 0, avgSteps: 0, turns: 0 };
    kE.eff = { working: true, thinking: false, pct: 50, src: "session" };
    kE.effAt = Date.now();
    const eta1 = kE.etaText(50);
    const eta2 = kE.etaText(50);
    check("ETA com taxa fixa e pct parado nao muda", eta1 === eta2 && /^~\d/.test(eta1), "1=" + eta1 + " 2=" + eta2);
    kE.state.session.turn.rateMs = 60000; // progresso 12x mais lento
    const eta3 = kE.etaText(50);
    check("ETA nao salta pra cima na hora (segura o valor anterior)", eta3 === eta1, "antes=" + eta1 + " depois=" + eta3);

    // 4) ETA por historico: base congelada no turno; mediana nova nao muda o valor
    kE.etaText(100); // limpa a histerese do teste anterior
    kE.state.session.turn.rateMs = 0;
    kE.state.session.turn.histMs = 60000;
    kE.state.session.turn.startedAt = Date.now() - 10000;
    kE.state.session.turn.floorPct = 50;
    kE.eff = { working: true, thinking: false, pct: 50, src: "session" };
    const h1 = kE.etaText(50);
    check("ETA de historico com base congelada = ~50s", h1 === "~50s", "got=" + h1);
    kE.state.session.stats.avgTurnMs = 600000; // mediana recalculada no meio do turno
    const h2 = kE.etaText(50);
    check("ETA de historico usa a base congelada (nao salta com a mediana)", h1 === h2 && /^~\d/.test(h1), h1 + " vs " + h2);
    check("ETA nunca e 'finalizando...'", h2.indexOf("finalizando") === -1, "got=" + h2);
  }

  console.log("== 1.3.3: sessao aberta no meio de um turno longo nao infla % nem zera o ETA ==");
  {
    const now = Date.now();
    const T0 = now - 600000; // o turno ja estava rodando ha 10 min ao abrir a sessao
    const U1 = T0 - 60000;
    // turno anterior: 56s de duracao e 3 passos
    const user = [
      { id: "u1", type: "user", time: { created: U1 } },
      { id: "u2", type: "user", time: { created: T0 } },
    ];
    const asst = [
      { id: "a1_0", type: "assistant", time: { created: U1 + 10000, firstToken: U1 + 12000, completed: U1 + 14000 }, content: [{ type: "text", text: "ok" }] },
      { id: "a1_1", type: "assistant", time: { created: U1 + 25000, firstToken: U1 + 27000, completed: U1 + 29000 }, content: [{ type: "text", text: "ok" }] },
      { id: "a1_2", type: "assistant", time: { created: U1 + 50000, firstToken: U1 + 52000, completed: U1 + 56000 }, content: [{ type: "text", text: "ok" }] },
      // turno corrente ja em producao (1 passo dado, tool rodando agora)
      { id: "a2_0", type: "assistant", time: { created: T0 + 5000, firstToken: T0 + 7000, streamed: T0 + 8000 }, content: [{ type: "tool", name: "shell", state: { status: "running" } }] },
    ];
    const { fetchImpl } = fakeServer({
      active: { ses_A: { type: "running" } },
      sessions: { ses_A: { id: "ses_A", title: "Longo", time: { updated: now, busy: T0 } } },
      messages: { ses_A: [...user, ...asst] },
      fsMode: "notfound",
    });
    const ctx = makeCtx(fetchImpl, { querySelector: screenSelectors({ [SEL_TAB]: tabFor("/server/sidecar/session/ses_A") }) });
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    const k = ctx.window.__kpr;
    await k.readSession(true);
    const s = k.state.session;
    check("historico: mediana da duracao = 56s", s.stats.avgTurnMs === 56000, JSON.stringify(s.stats));
    check("historico: mediana de passos = 3", s.stats.avgSteps === 3, JSON.stringify(s.stats));
    check("turno aberto no meio: 1 passo produzido contado", s.turn && s.turn.steps === 1, JSON.stringify(s.turn && s.turn.steps));
    const e = k.refreshEff(true);
    check("abrir sessao ja rodando ha 10min -> estimativa moderada (nao 95)", e.working === true && e.src === "session" && e.pct !== null && e.pct <= 50, JSON.stringify(e));
    check("barra nao sobe para 95 pelo tempo decorrido", e.pct < 95, "pct=" + e.pct);
    const eta = k.etaText(e.pct);
    check("ETA nao e ~1s ao abrir turno que ja passou da mediana", eta !== "~1s", "got=" + eta);
    check("ETA sem base depois da mediana = analisando...", eta === "analisando...", "got=" + eta);

    // estimativa direta: tempo sozinho para na mediana (~48), passos levam acima
    const turn = s.turn;
    const avgSteps = s.stats.avgSteps;
    turn.startedAt = Date.now() - 600000;
    turn.steps = 0;
    const longNoSteps = k.estimatePct(s, Date.now());
    check("estimatePct: 10min / mediana 56s e so tempo -> ~48 (<= 50)", longNoSteps !== null && longNoSteps >= 45 && longNoSteps <= 50, "pct=" + longNoSteps);
    turn.steps = avgSteps;
    const longWithSteps = k.estimatePct(s, Date.now());
    check("estimatePct: teto da media com passos = ~71 (nunca 95)", longWithSteps !== null && longWithSteps <= 71, "pct=" + longWithSteps);
    s.stats = { avgTurnMs: 60000, avgSteps: 0, turns: 1 };
    turn.steps = 0;
    turn.startedAt = Date.now() - 15000;
    const a = k.estimatePct(s, Date.now());
    turn.startedAt = Date.now() - 30000;
    const b = k.estimatePct(s, Date.now());
    turn.startedAt = Date.now() - 120000;
    const c = k.estimatePct(s, Date.now());
    check("estimatePct: cresce com o tempo e satura na mediana (a<b<c<=50)", a < b && b < c && c <= 50, a + "/" + b + "/" + c);

    // taxa: amostra colada/salto nao conta como ritmo; intervalo valido conta
    check("rateFromSamples: amostras coladas (dt<1s) -> sem taxa", k.rateFromSamples([{ t: 1000, pct: 10 }, { t: 1100, pct: 11 }]) === 0);
    check("rateFromSamples: salto de fonte (dp>10) -> ignorado", k.rateFromSamples([{ t: 1000, pct: 10 }, { t: 3000, pct: 60 }]) === 0);
    check("rateFromSamples: 2 pontos em 2s -> 1000ms/ponto", k.rateFromSamples([{ t: 1000, pct: 10 }, { t: 3000, pct: 12 }]) === 1000);
    check("rateFromSamples: descarta a colada e usa a ultima com dt>=1s", k.rateFromSamples([{ t: 1000, pct: 10 }, { t: 1500, pct: 11 }, { t: 3000, pct: 12 }]) === 1500);

    // ETA com historico esgotado e taxa: taxa manda; sem taxa: analisando...
    const ctxE = makeCtx(serverFetch(() => undefined), { querySelector: screenSelectors({}) });
    vm.runInContext(instrumented, ctxE, { filename: "index.js" });
    const kE = ctxE.window.__kpr;
    kE.state.session.id = "ses_E";
    kE.state.session.known = true;
    kE.state.session.running = true;
    kE.state.session.turn = {
      key: 2, startedAt: Date.now() - 120000, steps: 0, ids: {}, ended: false, fresh: false,
      checklistBase: "1", fileBaseAt: 0, floorPct: 48, rateMs: 0, histMs: 60000,
    };
    kE.state.session.stats = { avgTurnMs: 60000, avgSteps: 3, turns: 2 };
    kE.eff = { working: true, thinking: false, pct: 48, src: "session" };
    kE.effAt = Date.now();
    const late = kE.etaText(48);
    check("etaText: turno passou da mediana sem taxa -> analisando...", late === "analisando...", "got=" + late);
    const late99 = kE.etaText(99);
    check("etaText: passou da mediana com pct 99 -> analisando... (nunca ~1s)", late99 === "analisando...", "got=" + late99);
    kE.state.session.turn.rateMs = 1000;
    const lateRate = kE.etaText(90);
    check("etaText: passou da mediana mas tem taxa -> ~10s", lateRate === "~10s", "got=" + lateRate);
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
