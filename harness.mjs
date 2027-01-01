// Harness do kore-progress: roda o index.js num contexto isolado com mocks de
// window/document/fetch e valida a logica pura + o fluxo de leitura.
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
  "window.__kpr = { authAttempts, basicFromApiBase, interpret, clampPercent, etaText, dataPath, state, readProgress, refreshEff, paintHud, ensureBase, fetchWithFallback, hardRefresh, diagnose, scanWorking, workingTextHits, get effAt() { return effAt; }, get workingCacheAt() { return workingCacheAt; }, get workingHit() { return workingHit; }, get hudBtn() { return hudBtn; } };" +
  raw.slice(idx);

// ---------- mocks ----------
function mkEl(tag = "div") {
  const el = {
    tagName: tag,
    id: "",
    className: "",
    type: "",
    hidden: false,
    textContent: "",
    innerHTML: "",
    style: {},
    attrs: {},
    children: [],
    listeners: {},
    setAttribute(k, v) {
      this.attrs[k] = String(v);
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
    contains() {
      return true;
    },
  };
  return el;
}

function makeCtx(fetchImpl, opts = {}) {
  const body = mkEl("body");
  const doc = {
    body,
    readyState: "complete",
    createElement: (t) => mkEl(t),
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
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
    performance: { getEntriesByType: () => [] },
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

const flush = () => new Promise((r) => setImmediate(r));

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

// fetch que responde /api/info com o schema esperado pelo probeBase e o resto
// com a resposta do teste. `fsRes` pode ser objeto (mesma resposta sempre) ou
// funcao (chamada por tentativa, para observar a ordem de credencial).
function routerFetch(fsRes) {
  let n = 0;
  return async (url, opts) => {
    if (String(url).endsWith("/api/info")) {
      return res(200, { version: "9.9.9", paths: { tmp: "/tmp" } });
    }
    const out = typeof fsRes === "function" ? fsRes(n++, url, opts) : fsRes;
    return out;
  };
}

// ---------- testes ----------
async function main() {
  console.log("== auth / credencial ==");

  // sem user:pass em apiBase -> so 2 estrategias
  {
    const calls = [];
    const ctx = makeCtx(async (u, o) => (calls.push(o), res(401, {})), {
      Kore: { apiBase: "http://127.0.0.1:28897" },
    });
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    const att = ctx.window.__kpr.authAttempts();
    check("sem credencial em apiBase -> 2 tentativas", att.length === 2, "len=" + att.length);
    check("1a tentativa e credentials omit", att[0] && att[0].credentials === "omit");
    check("2a tentativa e credentials include", att[1] && att[1].credentials === "include");
    check("basicFromApiBase nulo sem user:pass", ctx.window.__kpr.basicFromApiBase() === null);
  }

  // com user:pass em apiBase -> 3 estrategias e Basic correto
  {
    const ctx = makeCtx(async () => res(401, {}), {
      Kore: { apiBase: "http://opencode:s3nh4@127.0.0.1:28897" },
    });
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    const att = ctx.window.__kpr.authAttempts();
    check("com credencial em apiBase -> 3 tentativas", att.length === 3, "len=" + att.length);
    const expect = "Basic " + btoa("opencode:s3nh4");
    check(
      "basicFromApiBase monta o Basic certo",
      ctx.window.__kpr.basicFromApiBase() === expect,
      "got=" + ctx.window.__kpr.basicFromApiBase()
    );
    check(
      "3a tentativa leva o Authorization",
      att[2] && att[2].headers && att[2].headers.Authorization === expect
    );
  }

  console.log("== interpret / clamp ==");
  {
    const ctx = makeCtx(async () => res(401, {}));
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    const k = ctx.window.__kpr;
    const p = k.interpret({ percent: 95, task: "t", label: "l", updated: "2027-01-01T00:00:00Z", steps: [] });
    check("interpret passa percent 95", p.percent === 95, "got=" + p.percent);
    check("interpret aceita steps[]", Array.isArray(p.steps));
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

  console.log("== readProgress: 404 vira recusa (auth), nao 'sem tarefa' ==");
  {
    const calls = [];
    const ctx = makeCtx(
      routerFetch((n, u, o) => (calls.push({ u, o }), res(404, "not found"))),
      { Kore: { apiBase: "http://127.0.0.1:28897" } }
    );
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    await ctx.window.__kpr.readProgress();
    const st = ctx.window.__kpr.state;
    check("404 -> status auth", st.status === "auth", "got=" + st.status);
    check("404 zera data", st.data === null);
    check("mensagem nomeia o 404", /404/.test(st.message), "msg=" + st.message);
    check("tentou mais de uma credencial", calls.length > 1, "calls=" + calls.length);
    check("1a chamada sem credencial", calls[0] && calls[0].o && calls[0].o.credentials === "omit");
  }

  console.log("== readProgress: 200 com % ==");
  {
    const ctx = makeCtx(
      routerFetch(
        res(200, { percent: 72, task: "x", label: "y", updated: "2027-01-01T00:00:00Z", steps: [] })
      )
    );
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    await ctx.window.__kpr.readProgress();
    const st = ctx.window.__kpr.state;
    check("200 -> status ok", st.status === "ok", "got=" + st.status);
    check("percent 72 guardado", st.data && st.data.percent === 72, "got=" + (st.data && st.data.percent));
    check("lastOkAt preenchido", st.lastOkAt > 0);
  }

  console.log("== readProgress: 401 ==");
  {
    const ctx = makeCtx(routerFetch(res(401, "unauthorized")));
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    await ctx.window.__kpr.readProgress();
    const st = ctx.window.__kpr.state;
    check("401 -> status auth", st.status === "auth", "got=" + st.status);
  }

  console.log("== readProgress: rede caida ==");
  {
    const ctx = makeCtx(
      routerFetch(() => {
        throw new Error("ECONNREFUSED");
      })
    );
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    await ctx.window.__kpr.readProgress();
    const st = ctx.window.__kpr.state;
    check("erro de rede -> status error", st.status === "error", "got=" + st.status);
    check("mensagem cita a rede", /rede/i.test(st.message), "msg=" + st.message);
  }

  console.log("== refreshEff / prioridade da fonte ==");
  {
    const ctx = makeCtx(async () => res(401, {}));
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    const k = ctx.window.__kpr;
    // sem dado e sem app: ocioso
    let e = k.refreshEff(true);
    check("sem dado e sem app -> ocioso", e.working === false && e.pct === null, JSON.stringify(e));
    // com dado zerado e sem app: continua ocioso (zerado nao conta como producao)
    k.state.status = "ok";
    k.state.data = { percent: 0, task: "", label: "", updated: new Date().toISOString(), steps: [] };
    e = k.refreshEff(true);
    check("percent 0 sem task -> ocioso", e.working === false, JSON.stringify(e));
    // com task e %: trabalhando
    k.state.data = { percent: 40, task: "build", label: "", updated: new Date().toISOString(), steps: [] };
    e = k.refreshEff(true);
    check("percent 40 com task -> trabalhando 40", e.working === true && e.pct === 40, JSON.stringify(e));
    check("fonte e o arquivo", e.src === "file", "src=" + e.src);
  }

  console.log("== HUD: sessao, slot unico e tarefa morta ==");
  {
    // sem sinal de sessao na pagina -> o slot inteiro fica escondido
    const ctx = makeCtx(async () => res(401, {}));
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    const k = ctx.window.__kpr;
    k.paintHud();
    const hud1 = ctx.document.body.children[ctx.document.body.children.length - 1];
    check(
      "fora de sessao -> HUD escondido",
      hud1 && hud1.style.display === "none",
      "display=" + (hud1 && hud1.style.display)
    );

    // com cabecalho de sessao: ocioso mostra a mensagem exata, sem barra
    const ctx2 = makeCtx(async () => res(401, {}));
    ctx2.document.querySelector = (sel) => (sel === ".session-header-layout" ? mkEl() : null);
    vm.runInContext(instrumented, ctx2, { filename: "index.js" });
    const k2 = ctx2.window.__kpr;
    k2.paintHud();
    const hud2 = ctx2.document.body.children[ctx2.document.body.children.length - 1];
    check(
      "em sessao -> HUD visivel",
      hud2 && hud2.style.display === "",
      "display=" + (hud2 && hud2.style.display)
    );
    check(
      "ocioso -> mensagem exata",
      hud2 && hud2.textContent === "Nada sendo produzido.",
      "txt=" + (hud2 && hud2.textContent)
    );
    check(
      "ocioso -> nenhuma barra no slot",
      hud2 && String(hud2.innerHTML).indexOf("kpr-hud-track") === -1,
      "html=" + (hud2 && hud2.innerHTML)
    );

    // trabalhando: a barra entra no mesmo slot e a mensagem some
    k2.state.status = "ok";
    k2.state.data = {
      percent: 40,
      task: "build",
      label: "",
      updated: new Date().toISOString(),
      steps: [],
    };
    // o eff tem cache de 300ms (mesmo caminho do app: o poll nao recompute a
    // cada tick); força o recalculo antes de repintar, como o poll faria
    k2.refreshEff(true);
    k2.paintHud();
    check(
      "trabalhando -> barra ocupa o slot",
      String(hud2.innerHTML).indexOf("kpr-hud-track") !== -1,
      "html=" + hud2.innerHTML
    );
    check(
      "trabalhando -> mensagem some",
      String(hud2.textContent).indexOf("Nada sendo produzido.") === -1,
      "txt=" + hud2.textContent
    );

    // arquivo desatualizado mas dentro da janela morta continua produzindo;
    // passou de 10 min sem escrita, volta a ociosidade
    const ctx3 = makeCtx(async () => res(401, {}));
    vm.runInContext(instrumented, ctx3, { filename: "index.js" });
    const k3 = ctx3.window.__kpr;
    k3.state.status = "ok";
    k3.state.data = {
      percent: 60,
      task: "x",
      label: "",
      updated: new Date(Date.now() - 120000).toISOString(),
      steps: [],
    };
    let e3 = k3.refreshEff(true);
    check(
      "arquivo de 2min atras ainda conta como producao",
      e3.working === true && e3.pct === 60,
      JSON.stringify(e3)
    );
    k3.state.data = {
      percent: 60,
      task: "x",
      label: "",
      updated: new Date(Date.now() - 700000).toISOString(),
      steps: [],
    };
    e3 = k3.refreshEff(true);
    check("arquivo de 11min atras vira ociosidade", e3.working === false, JSON.stringify(e3));
    k3.state.data = {
      percent: 100,
      task: "x",
      label: "",
      updated: new Date().toISOString(),
      steps: [],
    };
    e3 = k3.refreshEff(true);
    check(
      "100% recente ainda mostra a barra",
      e3.working === true && e3.pct === 100,
      JSON.stringify(e3)
    );
  }

  console.log("== botao de atualizar / diagnostico ==");
  {
    // um rotulo "Trabalhando" na pagina que NENHUM seletor de atributo acha:
    // e o caso da screenshot (pill visivel, detectores mudos)
    const leaf = mkEl("div");
    leaf.textContent = "Trabalhando";
    leaf.className = "timeline-status";
    const serve = { percent: 72, task: "build", label: "", updated: new Date().toISOString(), steps: [] };
    const ctx = makeCtx(routerFetch(() => res(200, serve)));
    ctx.document.querySelector = (sel) => (sel === ".session-header-layout" ? mkEl() : null);
    ctx.document.querySelectorAll = (sel) => (sel === "*" ? [leaf] : []);
    vm.runInContext(instrumented, ctx, { filename: "index.js" });
    const k = ctx.window.__kpr;
    k.paintHud();
    const hud = ctx.document.body.children[ctx.document.body.children.length - 1];
    check(
      "HUD ganha botao de atualizar",
      !!(k.hudBtn && k.hudBtn.attrs["data-kpr"] === "hud-refresh"),
      "attrs=" + JSON.stringify(k.hudBtn && k.hudBtn.attrs)
    );
    check("botao com aria-label Atualizar", !!(k.hudBtn && k.hudBtn.getAttribute("aria-label") === "Atualizar"));
    check("botao anexado ao HUD", !!(k.hudBtn && hud.children.indexOf(k.hudBtn) !== -1));

    // cache de 300ms segurando valor velho, que e o que o atualizar resolve
    await k.readProgress();
    k.refreshEff(true);
    serve.percent = 5;
    serve.updated = new Date().toISOString();
    check(
      "sem atualizar o cache segura a % antiga",
      k.refreshEff().pct === 72,
      "pct=" + k.refreshEff().pct
    );

    // clique: para o bubbling (nao abre o painel) e devolve o relatorio
    let stopped = false;
    const click = k.hudBtn.listeners.click && k.hudBtn.listeners.click[0];
    check("botao tem handler de click", typeof click === "function");
    const rep = await click({ stopPropagation: () => (stopped = true) });
    check("click impede a abertura do painel", stopped === true);
    check("click refaz a leitura", k.refreshEff().pct === 5, "pct=" + k.refreshEff().pct);
    check("relatorio ve o gate de sessao", rep && rep.gate === true, JSON.stringify(rep && rep.gate));
    check(
      "relatorio nomeia o rotulo que os seletores nao viram",
      rep && Array.isArray(rep.text) && rep.text.length === 1 && rep.text[0].text === "Trabalhando",
      JSON.stringify(rep && rep.text)
    );
    check(
      "relatorio diz que nenhum detector de atributo casou",
      rep && rep.hit === null,
      "hit=" + (rep && rep.hit)
    );
    check(
      "relatorio traz o eff recalculado",
      rep && rep.eff && rep.eff.working === true && rep.eff.pct === 5,
      JSON.stringify(rep && rep.eff)
    );
    check("scanWorking devolve nome ou null", k.scanWorking() === null, "hit=" + k.scanWorking());
    check("caches religados apos o clique", k.effAt > 0 && k.workingCacheAt > 0, "effAt=" + k.effAt);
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
