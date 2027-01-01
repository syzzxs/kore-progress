// Kore plugin: kore-progress. Barra de progresso do trabalho em tempo real.
// Fontes do dado (em prioridade):
//   1. Estado real da sessao exibida na tela, lido da API do servidor local
//      com o mesmo padrao de integracao da lara-motor: id da conversa aberta
//      pelo seletor da titlebar/navegacao (naTela), GET /api/session/active
//      (sessoes cujo agente esta rodando agora), GET /api/session/{id} (titulo,
//      time.busy = inicio do turno e time.idle = fim do turno), mensagens do
//      assistente (ultima mensagem, tool em andamento, primeiro token e o
//      tempo medio de pensamento) e do usuario (historico de turnos: tempo
//      total e passos produzidos por turno, que viram % e ETA do turno atual).
//      A % e o ETA seguem o turno pedido pelo usuario: crescem enquanto o
//      agente produz, viram 100% "Concluido" quando o turno termina e
//      reiniciam no proximo pedido (time.busy muda).
//   2. data/progress.json gravado pelo agente, lido pela API fs do servidor
//      local (GET /api/fs/read/<path>).
//   3. Fallback DOM (somente quando a API nao pode identificar a sessao).
// Descoberta de base igual ao kore-agent-pack/lara-motor: location.origin,
// Kore.apiBase, resource timing, storageSnapshot do Electron e o default
// 127.0.0.1:4096, filtrados por /api/info.
(() => {
  const ID = "kore-progress";
  const Kore = window.Kore || null;
  if (window.__koreProgressMounted) return;
  window.__koreProgressMounted = true;

  const DATA_PATH = "C:\\Users\\PC\\AppData\\Local\\Kore\\plugins\\kore-progress\\data\\progress.json";
  const POLL_OPEN_MS = 1000;
  const POLL_DOCK_MS = 2000;
  const STALE_MS = 45000;
  const PROBE_TIMEOUT_MS = 2500;
  const API_TIMEOUT_MS = 8000;
  const SESSION_CACHE_MS = 500;
  const MSG_CACHE_MS = 3000;
  const THINK_MAX_MS = 600000; // pensamento > 10min nao entra na media
  const HIST_CACHE_MS = 60000; // medias de turnos da sessao
  const TURN_MAX_MS = 1800000; // turno > 30min nao entra na media
  const HIST_ASST_LIMIT = 60;
  const HIST_USER_LIMIT = 20;
  const BACKOFF_MAX_MS = 8000;
  const RASCUNHO = "rascunho";

  let panel = null;
  let hud = null;
  let hudBtn = null;
  let hudMode = "";
  let counterTimer = null;
  let shownPct = 0;
  let msgCacheAt = 0;

  const state = {
    base: null,
    probing: null,
    data: null,
    status: "loading", // loading | ok | empty | auth | error
    message: "",
    lastOkAt: 0,
    lastPercent: null,
    notified100: false,
    timer: null,
    delay: POLL_DOCK_MS,
    opened: false,
    nextRetryAt: 0,
    session: {
      id: "",
      title: "",
      running: false,
      known: false,
      stale: false,
      checkedAt: 0,
      active: [],
      error: "",
      idleAt: 0,
      updatedAt: 0,
      busyAt: 0,
      thinkAvg: 0,
      msg: null,
      msgLoaded: false,
      histAt: 0,
      checklistSeen: "",
      stats: { avgTurnMs: 0, avgSteps: 0, turns: 0 },
      turn: null, // { key, startedAt, steps, ids, ended, fresh, checklistBase }
    },
  };

  const esc = (value) =>
    String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  const clampPercent = (raw) => {
    const n = Number(raw);
    if (!isFinite(n)) return 0;
    return Math.max(0, Math.min(100, Math.round(n)));
  };

  function dataPath() {
    try {
      const override = localStorage.getItem("kore-progress:path");
      if (override && (/^[A-Za-z]:[\\/]/.test(override) || /^\//.test(override))) return override;
    } catch (err) {
      // localStorage bloqueado: segue com o caminho padrao
    }
    return DATA_PATH;
  }

  function notify(message) {
    try {
      if (typeof kore !== "undefined" && kore && typeof kore.toast === "function") {
        kore.toast(message);
        return;
      }
    } catch (err) {
      // sem kore no sandbox
    }
    try {
      if (Kore && typeof Kore.toast === "function") Kore.toast(message);
    } catch (err2) {
      // sem toast: o painel continua mostrando o estado
    }
  }

  // Diagnostico no console do renderer: cai no renderer.log do Kore e e o que
  // destrava o debug quando a leitura falha so dentro do app.
  let lastDiag = "";
  function logDiag(msg) {
    try {
      if (msg === lastDiag) return;
      lastDiag = msg;
      console.log("[kore-progress] " + msg);
    } catch (err) {
      // sem console: o estado continua visivel no painel
    }
  }

  // Mesmo log sem dedupe: o botao de atualizar tem que repetir a mesma linha
  // a cada clique, senao o segundo clique nao deixa rastro no renderer.log.
  function logDiagForce(msg) {
    try {
      lastDiag = msg;
      console.log("[kore-progress] " + msg);
    } catch (err) {
      // sem console: o relatorio continua no retorno do hardRefresh
    }
  }

  // ---------------- descoberta do servidor ----------------

  function collectUrls(node, out, depth) {
    if (!node || typeof node !== "object" || depth > 6) return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) collectUrls(node[i], out, depth + 1);
      return;
    }
    const keys = ["url", "n", "baseUrl", "origin"];
    for (const k of keys) {
      const value = node[k];
      if (typeof value === "string" && /^https?:\/\//i.test(value)) out.push(value);
    }
    for (const key in node) {
      const child = node[key];
      if (child && typeof child === "object") collectUrls(child, out, depth + 1);
    }
  }

  async function snapshotUrls() {
    const found = [];
    try {
      const electron = typeof window !== "undefined" ? window.electron : null;
      const snapshot = electron ? electron.storageSnapshot : null;
      if (!snapshot || typeof snapshot.then !== "function") return found;
      const data = await snapshot;
      if (!data || typeof data !== "object") return found;
      for (const store in data) {
        const items = data[store] && data[store].items;
        if (!items || typeof items !== "object") continue;
        for (const key in items) {
          const raw = items[key];
          if (typeof raw !== "string" || !/[\s]*[\[{]/.test(raw)) continue;
          try {
            collectUrls(JSON.parse(raw), found, 0);
          } catch (err) {
            // item nao-JSON, ignora
          }
        }
      }
    } catch (err) {
      // sem snapshot: segue para resource timing e defaults
    }
    return found;
  }

  // Mesmo filtro da lara-motor: o chat do Kore e um servidor local que fala
  // /api/... (127.0.0.1|localhost); a porta 41990 e o daemon interno e sai.
  function resourceUrls() {
    const found = [];
    try {
      const entries = performance.getEntriesByType("resource") || [];
      for (let i = entries.length - 1; i >= 0; i--) {
        const name = entries[i] && entries[i].name;
        if (!name) continue;
        try {
          const parsed = new URL(name);
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
          if (!/^(127\.0\.0\.1|localhost)$/.test(parsed.hostname)) continue;
          if (parsed.port === "41990") continue;
          if (parsed.pathname.indexOf("/api/") !== 0) continue;
          found.push(parsed.origin);
        } catch (err) {
          // URL invalida, ignora
        }
      }
    } catch (err) {
      // sem performance, ignora
    }
    return found;
  }

  function acceptCandidate(url, out, seen) {
    if (!url || typeof url !== "string") return;
    const base = url.replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(base)) return;
    const key = base.toLowerCase();
    if (seen[key]) return;
    seen[key] = true;
    out.push(base);
  }

  async function candidates() {
    const out = [];
    const seen = Object.create(null);

    // primeiro o que a propria janela ja falou (mais recente primeiro), como a lara
    const resources = resourceUrls();
    for (let i = 0; i < resources.length; i++) acceptCandidate(resources[i], out, seen);

    if (Kore && typeof Kore.apiBase === "string") acceptCandidate(Kore.apiBase, out, seen);

    try {
      if (location.protocol === "http:" || location.protocol === "https:") {
        acceptCandidate(location.origin, out, seen);
      }
    } catch (err) {
      // sem location
    }

    const stored = await snapshotUrls();
    for (let i = 0; i < stored.length; i++) acceptCandidate(stored[i], out, seen);

    acceptCandidate("http://127.0.0.1:4096", out, seen);
    acceptCandidate("http://localhost:4096", out, seen);
    return out;
  }

  // Credencial Basic embutida em Kore.apiBase (http://user:pass@host), quando
  // existir. E o unico jeito do renderer autenticar sem ler arquivo.
  function basicFromApiBase() {
    try {
      const raw = Kore && typeof Kore.apiBase === "string" ? Kore.apiBase : "";
      const m = /^https?:\/\/([^/@\s]+):([^/@\s]*)@/.exec(raw);
      if (!m) return null;
      return "Basic " + btoa(decodeURIComponent(m[1]) + ":" + decodeURIComponent(m[2]));
    } catch (err) {
      return null;
    }
  }

  function withTimeout(ms, fn) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    try {
      return Promise.resolve(fn(controller.signal)).finally(() => clearTimeout(timer));
    } catch (err) {
      clearTimeout(timer);
      return Promise.reject(err);
    }
  }

  // fetch cru contra o servidor local: sem opcoes de credencial, igual a
  // lara-motor (o sandbox do plugin injeta o Authorization no top-level frame;
  // credentials:"omit" bloqueava a injecao e devolvia 401).
  function rawFetch(url, opts) {
    const options = opts || {};
    return withTimeout(API_TIMEOUT_MS, (signal) => fetch(url, { method: options.method || "GET", signal: signal }));
  }

  async function probeBase(base) {
    try {
      const res = await withTimeout(PROBE_TIMEOUT_MS, (signal) => fetch(base + "/api/info", { signal: signal }));
      if (!res || !res.ok) return null;
      const info = await res.json();
      if (!info || typeof info.version !== "string") return null;
      if (!info.paths || typeof info.paths.tmp !== "string") return null;
      return base;
    } catch (err) {
      return null;
    }
  }

  async function ensureBase() {
    if (state.base) return state.base;
    if (state.probing) return state.probing;
    state.probing = (async () => {
      const list = await candidates();
      for (const base of list) {
        const hit = await probeBase(base);
        if (hit) {
          state.base = hit;
          logDiag("base aceita: " + hit);
          return hit;
        }
      }
      return null;
    })().finally(() => {
      state.probing = null;
    });
    return state.probing;
  }

  // ---------------- API do servidor local ----------------

  // Mesma forma da lara-motor: devolve o JSON (ou null em 204), lanca Error
  // com status/mensagem quando a rota recusa. Se a porta mudou (o Kore
  // reiniciou), redescobre a base uma vez e repete o GET.
  async function api(metodo, caminho) {
    let base = await ensureBase();
    if (!base) throw new Error("Servidor local nao respondeu em /api/info.");
    const attempt = async (b) => {
      const res = await rawFetch(b + caminho, { method: metodo || "GET" });
      if (res.status === 204) return { status: 204, ok: true, data: null };
      let data = null;
      try {
        data = await res.json();
      } catch (err) {
        // corpo vazio ou nao-JSON
      }
      return { status: res.status, ok: res.ok, data: data };
    };
    let out;
    try {
      out = await attempt(base);
    } catch (err) {
      state.base = null;
      base = await ensureBase();
      if (!base) throw err;
      out = await attempt(base);
    }
    if ((out.status === 401 || out.status === 403) && !out.ok) {
      const basic = basicFromApiBase();
      if (basic) {
        const res = await withTimeout(API_TIMEOUT_MS, (signal) =>
          fetch(base + caminho, { method: metodo || "GET", signal: signal, headers: { Authorization: basic } })
        );
        if (res.status === 204) return null;
        let data = null;
        try {
          data = await res.json();
        } catch (err) {
          // corpo vazio
        }
        out = { status: res.status, ok: res.ok, data: data };
      }
    }
    if (!out.ok) {
      const msg =
        (out.data && (out.data.message || (out.data.data && out.data.data.message))) || "HTTP " + out.status;
      const error = new Error(msg);
      error.status = out.status;
      error.data = out.data;
      throw error;
    }
    return out.data;
  }

  // ---------------- sessao exibida na tela ----------------

  // Mesmo seletor da lara-motor (index.js, "a conversa que esta na tela"):
  // href da aba ativa da titlebar ou data-row da linha ativa da navegacao.
  // Devolve o id da sessao, RASCUNHO (conversa nova ainda sem id) ou '' fora
  // de uma sessao. So a sessao da tela conta: outra sessao rodando em paralelo
  // nao pode ser confundida com esta.
  function naTela() {
    if (typeof document.querySelector !== "function") return "";
    try {
      const a = document.querySelector(
        '[data-titlebar-tab-link][aria-current="page"], [data-titlebar-tab][data-active="true"] [data-titlebar-tab-link]'
      );
      let onde = "";
      if (a && typeof a.getAttribute === "function") onde = a.getAttribute("href") || "";
      if (!onde) {
        const row = document.querySelector('[data-slot="navigation-row"][data-active="true"]');
        if (row) {
          onde =
            (row.dataset && row.dataset.row) ||
            (typeof row.getAttribute === "function" ? row.getAttribute("data-row") : "") ||
            "";
        }
      }
      const m = String(onde).match(/\/server\/([^/]+)\/session\/([^/?#]+)/);
      if (m) return decodeURIComponent(m[2]);
      return /draft/.test(onde) ? RASCUNHO : "";
    } catch (err) {
      return "";
    }
  }

  function sessionEndpoint(id, resto) {
    return "/api/session/" + encodeURIComponent(id) + (resto || "");
  }

  // Ultima mensagem do assistente naquela sessao: e o historico que diz o que
  // esta acontecendo agora (mensagem sem completed, tool com status running).
  async function readLastMessage(s, id, force) {
    const now = Date.now();
    if (!force && s.msg && now - msgCacheAt < MSG_CACHE_MS) return s.msg;
    try {
      const got = await api("GET", sessionEndpoint(id, "/message?type=assistant&order=desc&limit=10"));
      msgCacheAt = now;
      const list = (got && got.data) || [];
      const last = list[0] || null;
      if (!last) {
        s.msg = null;
        s.msgLoaded = true;
        return null;
      }
      // tempo medio de pensamento da sessao: firstToken - created das
      // respostas ja emitidas (a media vira o "~9s" do estado Pensando)
      let thinkSum = 0;
      let thinkN = 0;
      for (let i = 0; i < list.length; i++) {
        const t = (list[i] && list[i].time) || {};
        if (!t.created || !t.firstToken) continue;
        const delta = t.firstToken - t.created;
        if (delta > 0 && delta <= THINK_MAX_MS) {
          thinkSum += delta;
          thinkN++;
        }
      }
      if (!s.thinkAvg && thinkN) s.thinkAvg = Math.round(thinkSum / thinkN);
      // passos produzidos no turno corrente: cada mensagem do assistente
      // criada depois de time.busy e uma etapa entregue pelo agente
      if (s.turn && s.turn.key) {
        const from = (s.busyAt || s.turn.key) - 1500;
        for (let i = 0; i < list.length; i++) {
          const m = list[i];
          const c = m && m.time && m.time.created;
          if (!m || !m.id || !c || c < from) continue;
          if (!s.turn.ids[m.id]) {
            s.turn.ids[m.id] = 1;
            s.turn.steps = (s.turn.steps || 0) + 1;
          }
        }
      }
      const time = last.time || {};
      const parts = Array.isArray(last.content) ? last.content : [];
      const tools = parts.filter((p) => p && p.type === "tool");
      const runningTool = tools.filter((p) => p.state && p.state.status === "running").pop() || null;
      const lastTool = tools.length ? tools[tools.length - 1] : null;
      const texts = parts
        .filter((p) => p && p.type === "text" && typeof p.text === "string")
        .map((p) => p.text.trim())
        .filter(Boolean);
      s.msg = {
        id: last.id || "",
        completed: !!time.completed,
        created: time.created || 0,
        firstToken: time.firstToken || 0,
        streamed: time.streamed || 0,
        activity: runningTool ? runningTool.name : null,
        toolName: lastTool ? lastTool.name : null,
        toolStatus: lastTool && lastTool.state ? lastTool.state.status || "" : "",
        hasTool: tools.length > 0,
        hasText: texts.length > 0,
        textTail: texts.length ? texts[texts.length - 1].slice(-160) : "",
      };
      s.msgLoaded = true;
      return s.msg;
    } catch (err) {
      msgCacheAt = now;
      return s.msg;
    }
  }

  function median(nums) {
    if (!nums || !nums.length) return 0;
    const a = nums.slice().sort((x, y) => x - y);
    const m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : Math.round((a[m - 1] + a[m]) / 2);
  }

  // Historico da sessao lido da API (mensagens do usuario + do assistente):
  // duracao e numero de passos (mensagens) de cada turno ja concluido, e o
  // tempo medio de pensamento (firstToken - created). As medias (mediana)
  // viram a % e o ETA estimados do turno corrente enquanto ele roda.
  async function readHistory(s, id, force) {
    const now = Date.now();
    if (!force && s.histAt && now - s.histAt < HIST_CACHE_MS) return s.stats;
    try {
      const got = await Promise.all([
        api("GET", sessionEndpoint(id, "/message?type=user&order=desc&limit=" + HIST_USER_LIMIT)),
        api("GET", sessionEndpoint(id, "/message?type=assistant&order=desc&limit=" + HIST_ASST_LIMIT)),
      ]);
      const users = ((got[0] && got[0].data) || [])
        .map((m) => (m && m.time && m.time.created) || 0)
        .filter((t) => t > 0)
        .sort((x, y) => x - y);
      const asst = ((got[1] && got[1].data) || [])
        .filter((m) => m && m.time && m.time.created)
        .sort((x, y) => x.time.created - y.time.created);
      let thinkSum = 0;
      let thinkN = 0;
      for (let i = 0; i < asst.length; i++) {
        const t = asst[i].time || {};
        if (!t.created || !t.firstToken) continue;
        const delta = t.firstToken - t.created;
        if (delta > 0 && delta <= THINK_MAX_MS) {
          thinkSum += delta;
          thinkN++;
        }
      }
      if (thinkN) s.thinkAvg = Math.round(thinkSum / thinkN);
      const busy = s.busyAt || 0;
      const durs = [];
      const steps = [];
      for (let i = 0; i < users.length; i++) {
        const u0 = users[i];
        if (busy && Math.abs(u0 - busy) < 2000) continue; // turno corrente em andamento
        const u1 = i + 1 < users.length ? users[i + 1] : Infinity;
        let count = 0;
        let end = 0;
        for (let j = 0; j < asst.length; j++) {
          const m = asst[j];
          const c = m.time.created;
          if (c < u0 || c >= u1) continue;
          count++;
          const t = m.time.completed || m.time.streamed || c;
          if (t > end) end = t;
        }
        if (!count) continue;
        const dur = end - u0;
        if (dur > 0 && dur <= TURN_MAX_MS) {
          durs.push(dur);
          steps.push(count);
        }
      }
      s.stats = {
        avgTurnMs: median(durs),
        avgSteps: median(steps),
        turns: durs.length,
      };
      s.histAt = now;
      // passos ja produzidos no turno corrente (caso o plugin entre no meio)
      if (s.turn && s.turn.key && s.running) {
        const from = (busy || s.turn.key) - 1500;
        for (let i = 0; i < asst.length; i++) {
          const m = asst[i];
          if (!m.id || m.time.created < from) continue;
          if (!s.turn.ids[m.id]) {
            s.turn.ids[m.id] = 1;
            s.turn.steps = (s.turn.steps || 0) + 1;
          }
        }
      }
    } catch (err) {
      s.histAt = now;
    }
    return s.stats;
  }

  // Ciclo por turno: time.busy marca o inicio do pedido atual; time.idle
  // maior que busy confirma a entrega. Turno novo zera a % (amostras e
  // contador) e agenda o recalculo das medias; sessao parada com turno
  // entregue fica em "Concluido" ate chegar o proximo pedido.
  function syncTurn(s, now) {
    if (!s || !s.id || s.id === RASCUNHO) return;
    if (s.stale) return;
    const busy = s.busyAt || 0;
    const idle = s.idleAt || 0;
    const prev = s.turn;
    // marca do progress.json que existia quando o turno comecou: valor com
    // updated ate essa marca (ou anterior a busy) e heranca do turno anterior
    const fileNow = Date.parse((state.data && state.data.updated) || "") || 0;
    if (s.running) {
      const key = busy || (prev && prev.key ? prev.key : now);
      if (!prev || prev.key !== key || prev.ended) {
        // checklist visto por ultimo antes do pedido novo e a base: o valor
        // herdado do turno anterior (ex.: 98/100 parado) nunca vira progresso.
        // Sem valor observado, a primeira leitura do turno grava a base.
        s.turn = {
          key: key,
          startedAt: key,
          fromBusy: !!busy,
          steps: 0,
          ids: {},
          ended: false,
          fresh: true,
          checklistBase: s.checklistSeen || null,
          fileBaseAt: fileNow,
        };
        s.msg = null;
        s.msgLoaded = false;
        msgCacheAt = 0;
        samples.length = 0;
        shownPct = 0;
        effAt = 0;
        thinkEdgeAt = 0;
      }
      s.turn.ended = false;
    } else if (busy > 0 && idle >= busy - 1500) {
      // sessao parada com time.idle >= time.busy: o turno pedido terminou.
      // A chave nova (busy) sem passar por running = turno inteiro entre
      // duas leituras: comeca um turno encerrado sem passos observados.
      if (!prev || prev.key !== busy) {
        s.turn = {
          key: busy,
          startedAt: busy,
          fromBusy: true,
          steps: 0,
          ids: {},
          ended: true,
          fresh: false,
          checklistBase: s.checklistSeen || null,
          fileBaseAt: fileNow,
        };
      } else {
        prev.ended = true;
      }
    }
  }

  // Le o estado real da sessao na tela: quem e (id, titulo), se o agente esta
  // rodando agora (/api/session/active) e o que estava fazendo (ultima
  // mensagem). Falha transitoria de rede/API mantem o ultimo estado conhecido
  // (nunca vira "parado" por engano); se a sessao nunca foi lida, known=false
  // e o fallback DOM assume. 404 na sessao = ela sumiu de fato: para.
  async function readSession(force) {
    const id = naTela();
    const now = Date.now();
    if (id !== state.session.id) {
      state.session = {
        id: id,
        title: "",
        running: false,
        known: id === RASCUNHO,
        stale: false,
        checkedAt: 0,
        active: [],
        error: "",
        idleAt: 0,
        updatedAt: 0,
        busyAt: 0,
        outcome: "",
        thinkAvg: 0,
        msg: null,
        msgLoaded: false,
        histAt: 0,
        checklistSeen: "",
        stats: { avgTurnMs: 0, avgSteps: 0, turns: 0 },
        turn: null,
      };
      msgCacheAt = 0;
      samples.length = 0;
      shownPct = 0;
      effAt = 0;
    }
    const s = state.session;
    if (!id) {
      s.running = false;
      s.known = false;
      s.stale = false;
      s.title = "";
      s.active = [];
      s.msg = null;
      s.error = "";
      s.checkedAt = now;
      return s;
    }
    if (id === RASCUNHO) {
      s.running = false;
      s.known = true;
      s.stale = false;
      s.title = "";
      s.active = [];
      s.msg = null;
      s.error = "";
      s.checkedAt = now;
      return s;
    }
    if (!force && now - s.checkedAt < SESSION_CACHE_MS) return s;
    try {
      const active = await api("GET", "/api/session/active");
      const map = active && active.data ? active.data : {};
      const ids = Object.keys(map).filter((k) => map[k] && map[k].type === "running");
      const info = await api("GET", sessionEndpoint(id));
      const data = info && info.data ? info.data : {};
      s.active = ids;
      s.running = ids.indexOf(id) !== -1;
      s.title = typeof data.title === "string" ? data.title : s.title;
      s.idleAt = data.time && data.time.idle ? data.time.idle : 0;
      s.updatedAt = data.time && data.time.updated ? data.time.updated : 0;
      // time.busy = inicio do turno corrente (medido na API: bate com o
      // time.created da ultima mensagem do usuario e muda a cada pedido)
      s.busyAt = data.time && data.time.busy ? data.time.busy : 0;
      // desfecho do turno (medido na API): "succeeded", "failed" ou vazio.
      // Turno encerrado com falha nao vira "Concluido".
      s.outcome = typeof data.outcome === "string" ? data.outcome : "";
      s.known = true;
      s.stale = false;
      s.error = "";
      s.checkedAt = now;
      syncTurn(s, now);
      if (s.turn && s.turn.fresh) {
        s.turn.fresh = false;
        s.histAt = 0;
        await readHistory(s, id, true);
      }
    } catch (err) {
      s.error = err && err.message ? err.message : "erro";
      s.stale = true;
      if (err && err.status === 404) {
        // a sessao nao existe mais no servidor: encerrada de fato
        s.running = false;
        s.known = true;
        s.active = [];
      }
      // erro transitorio com estado ja conhecido: mantem known/running ate a
      // proxima leitura boa; se nunca foi lida, known continua false e o
      // refreshEff cai no fallback DOM (o harness cobre os dois casos).
      s.checkedAt = 0;
      logDiag("sessao " + id + " falhou: " + s.error);
      return s;
    }
    if (s.running) {
      await readLastMessage(s, id, !!force);
      // medias da sessao (turnos passados + tempo de pensamento): a funcao
      // respeita o cache de 60s e refaz a leitura quando o turno muda
      await readHistory(s, id, !!force);
    }
    return s;
  }

  // ---------------- leitura do progresso ----------------

  function interpret(payload) {
    let parsed = payload;
    if (typeof parsed === "string") {
      try {
        parsed = JSON.parse(parsed);
      } catch (err) {
        throw new Error("JSON invalido no progress.json");
      }
    }
    if (parsed && typeof parsed === "object" && typeof parsed.data === "string" && !("percent" in parsed)) {
      try {
        parsed = JSON.parse(parsed.data);
      } catch (err) {
        throw new Error("JSON invalido no progress.json");
      }
    }
    if (!parsed || typeof parsed !== "object") throw new Error("progress.json sem objeto");
    return {
      percent: clampPercent(parsed.percent),
      label: typeof parsed.label === "string" ? parsed.label : "",
      task: typeof parsed.task === "string" ? parsed.task : "",
      updated: typeof parsed.updated === "string" ? parsed.updated : "",
      sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : "",
      steps: Array.isArray(parsed.steps)
        ? parsed.steps
            .filter((s) => s && typeof s === "object")
            .slice(-10)
            .map((s) => ({
              name: typeof s.name === "string" ? s.name : "",
              percent: clampPercent(s.percent),
            }))
        : [],
    };
  }

  async function readProgress() {
    const base = await ensureBase();
    if (!base) {
      state.status = "error";
      state.message = "Servidor local nao respondeu em /api/info.";
      return;
    }
    const url = base + "/api/fs/read/" + encodeURIComponent(dataPath());
    let res;
    try {
      res = await rawFetch(url, { method: "GET" });
    } catch (err) {
      state.status = "error";
      state.message = "Falha de rede: " + (err && err.message ? err.message : "desconhecida");
      logDiag("fs/read rede falhou: " + state.message);
      return;
    }
    if (res.status === 404) {
      // 404 do proprio fs com FileNotFoundError = arquivo ainda nao existe
      // (sem tarefa). Qualquer outro 404 e recusa de rota/auth.
      let body = null;
      try {
        body = await res.json();
      } catch (err) {
        // corpo ilegivel
      }
      if (body && body._tag === "FileNotFoundError") {
        state.status = "empty";
        state.message = "progress.json ainda nao foi gravado.";
        state.data = null;
        return;
      }
      state.status = "auth";
      state.message = "Servidor local recusou a leitura (HTTP 404).";
      state.data = null;
      return;
    }
    if (res.status === 401 || res.status === 403) {
      state.status = "auth";
      state.message = "Servidor local sem sessao autenticada (HTTP " + res.status + ").";
      logDiag("fs/read sem auth (HTTP " + res.status + ")");
      return;
    }
    if (!res.ok) {
      state.status = "error";
      state.message = "HTTP " + res.status + " ao ler progress.json.";
      return;
    }
    let payload;
    try {
      payload = await res.json();
    } catch (err) {
      state.status = "error";
      state.message = "Resposta ilegivel (escrita em andamento?).";
      return;
    }
    try {
      state.data = interpret(payload);
      state.status = "ok";
      state.message = "";
      state.lastOkAt = Date.now();
      logDiag("fs/read ok pct=" + state.data.percent);
    } catch (err) {
      state.status = "error";
      state.message = err && err.message ? err.message : "progress.json invalido.";
      return;
    }
    const pct = state.data.percent;
    if (state.lastPercent !== null && state.lastPercent < 100 && pct === 100 && !state.notified100) {
      state.notified100 = true;
      notify("Progresso completo: 100% - " + (state.data.label || state.data.task || "tarefa concluida"));
    }
    if (pct < 100) state.notified100 = false;
    state.lastPercent = pct;
  }

  // ---------------- relogio de atualizacao ----------------

  async function tick(force) {
    try {
      await readSession(!!force);
      await readProgress();
    } catch (err) {
      state.status = "error";
      state.message = "Falha inesperada: " + (err && err.message ? err.message : "desconhecida");
    }
    paint();
    schedule();
  }

  function schedule() {
    if (state.timer) clearTimeout(state.timer);
    const base = state.opened ? POLL_OPEN_MS : POLL_DOCK_MS;
    let delay = base;
    if (state.status === "error" || state.status === "auth") {
      delay = Math.min(BACKOFF_MAX_MS, Math.max(base, (state.delay || base) * 2));
    }
    state.delay = delay;
    state.timer = setTimeout(tick, delay);
  }

  function refreshNow() {
    if (state.timer) clearTimeout(state.timer);
    tick(true);
  }

  // ---------------- render ----------------

  function ageText(iso) {
    const at = Date.parse(iso);
    if (!isFinite(at)) return "sem carimbo";
    const secs = Math.max(0, Math.round((Date.now() - at) / 1000));
    if (secs < 5) return "agora";
    if (secs < 60) return "ha " + secs + "s";
    const mins = Math.round(secs / 60);
    if (mins < 60) return "ha " + mins + "min";
    return "ha " + Math.round(mins / 60) + "h";
  }

  function isStale() {
    if (!state.data || !state.data.updated) return false;
    const at = Date.parse(state.data.updated);
    if (!isFinite(at)) return false;
    return Date.now() - at > STALE_MS;
  }

  function statusInfo() {
    if (eff.thinking) return { cls: "kp-ok", text: "pensando" };
    if (state.status === "loading") return { cls: "kp-load", text: "lendo..." };
    if (state.status === "empty") {
      if (state.session && state.session.running) return { cls: "kp-ok", text: "trabalhando" };
      return { cls: "kp-idle", text: "sem tarefa" };
    }
    if (state.status === "auth") return { cls: "kp-bad", text: "sem sessao" };
    if (state.status === "error") {
      if (state.session && state.session.running) return { cls: "kp-ok", text: "trabalhando" };
      return { cls: "kp-bad", text: "erro" };
    }
    if (isStale()) return { cls: "kp-warn", text: "desatualizado" };
    return { cls: "kp-ok", text: "ao vivo" };
  }

  function paint() {
    const pct = state.status === "ok" && state.data ? state.data.percent : null;
    const info = statusInfo();

    positionHud();
    paintHud();

    if (!panel) return;
    const q = (sel) => panel.querySelector(sel);

    q('[data-kpr="status"]').className = "kpr-status " + info.cls;
    q('[data-kpr="status"]').textContent = info.text;
    q('[data-kpr="pct"]').textContent = pct === null ? "--" : pct + "%";
    q('[data-kpr="fill"]').style.width = (pct === null ? 0 : pct) + "%";
    q('[data-kpr="fill"]').className = "kpr-fill " + info.cls;

    const data = state.data;
    const s = state.session;
    const activity = s.msg && (s.msg.activity || (s.msg.completed ? "" : "respondendo"));
    q('[data-kpr="task"]').textContent =
      data && data.task ? data.task : s.title ? s.title : "Nenhuma tarefa ativa";
    let labelText;
    if (eff.thinking) {
      const avg = thinkAvgText(s);
      labelText = "Pensando..." + (avg ? " " + avg : "");
    } else if (state.status === "ok") {
      labelText =
        data.label ||
        (s.running
          ? "Trabalhando" + (activity ? ": " + activity : "")
          : pct === null
            ? ""
            : pct === 100 && eff.src === "done"
              ? "Concluído"
              : pct + "% concluído");
    } else if (s.running) {
      labelText = "Trabalhando" + (activity ? ": " + activity : "");
    } else {
      labelText = state.message || "Aguardando o agente gravar progress.json.";
    }
    q('[data-kpr="label"]').textContent = labelText;
    q('[data-kpr="age"]').textContent =
      state.status === "ok" && data
        ? "atualizado " + ageText(data.updated)
        : s.id
          ? "sessao " + (s.id === RASCUNHO ? "nova" : s.id.slice(0, 12))
          : "sem dado novo";

    const steps = data && data.steps && data.steps.length ? data.steps : [];
    const stepsEl = q('[data-kpr="steps"]');
    stepsEl.hidden = steps.length === 0;
    stepsEl.innerHTML = steps.length
      ? steps
          .map(
            (step) =>
              '<li><span class="kpr-step-name">' +
              esc(step.name || "etapa") +
              '</span><span class="kpr-step-pct">' +
              step.percent +
              "%</span></li>"
          )
          .join("")
      : "";

    q('[data-kpr="path"]').textContent = dataPath();
    q('[data-kpr="interval"]').textContent = state.opened
      ? "poll " + POLL_OPEN_MS + "ms"
      : "poll " + POLL_DOCK_MS + "ms";
  }

  // ---------------- painel ----------------

  function openPanel() {
    if (panel) {
      panel.style.display = "grid";
      state.opened = true;
      paint();
      refreshNow();
      return;
    }
    panel = document.createElement("div");
    panel.className = "kpr-backdrop";
    panel.innerHTML = [
      '<section class="kpr-panel" role="dialog" aria-modal="true" aria-label="Progresso do trabalho">',
      '  <header class="kpr-head">',
      '    <div>',
      '      <div class="kpr-title">Progresso do trabalho</div>',
      '      <div class="kpr-sub">sessao ativa do Kore + data/progress.json</div>',
      '    </div>',
      '    <button type="button" class="kpr-close" data-kpr="close" aria-label="Fechar">X</button>',
      '  </header>',
      '  <div class="kpr-hero">',
      '    <div class="kpr-pct" data-kpr="pct">--</div>',
      '    <div class="kpr-track"><div class="kpr-fill" data-kpr="fill" style="width:0%"></div></div>',
      '    <div class="kpr-meta">',
      '      <span class="kpr-status" data-kpr="status">lendo...</span>',
      '      <span class="kpr-age" data-kpr="age">sem dado novo</span>',
      '    </div>',
      '  </div>',
      '  <div class="kpr-body">',
      '    <div class="kpr-task" data-kpr="task">Nenhuma tarefa ativa</div>',
      '    <div class="kpr-label" data-kpr="label">Aguardando o agente gravar progress.json.</div>',
      '    <ul class="kpr-steps" data-kpr="steps" hidden></ul>',
      '  </div>',
      '  <footer class="kpr-foot">',
      '    <span class="kpr-path" data-kpr="path"></span>',
      '    <span class="kpr-right">',
      '      <span data-kpr="interval"></span>',
      '      <button type="button" class="kpr-btn" data-kpr="now">Atualizar</button>',
      '    </span>',
      '  </footer>',
      '</section>',
    ].join("");
    document.body.appendChild(panel);

    panel.querySelector('[data-kpr="close"]').addEventListener("click", closePanel);
    panel.querySelector('[data-kpr="now"]').addEventListener("click", () => refreshNow());
    panel.addEventListener("click", (e) => {
      if (e.target === panel) closePanel();
    });

    state.opened = true;
    paint();
    refreshNow();
    const closeBtn = panel.querySelector('[data-kpr="close"]');
    if (closeBtn) closeBtn.focus();
  }

  function closePanel() {
    if (!panel) return;
    panel.remove();
    panel = null;
    state.opened = false;
    paint();
  }

  // ---------------- HUD no canto superior esquerdo ----------------

  // Sem atualizacao ha 10 min a tarefa foi abandonada: volta a mensagem de
  // ociosidade. 100% recente ainda conta como producao (acabou de terminar).
  const DEAD_MS = 600000;

  // O progress.json e da instalacao, nao de uma sessao: quando ele declara
  // sessionId, so vale para aquela sessao (nao confunde duas conversas).
  function fileMatchesSession() {
    const d = state.data;
    if (!d) return false;
    if (!d.sessionId) return true;
    const sid = state.session && state.session.id;
    if (!sid || sid === RASCUNHO) return false;
    return d.sessionId === sid;
  }

  function producing() {
    if (state.status !== "ok" || !state.data) return false;
    if (!fileMatchesSession()) return false;
    const d = state.data;
    const at = Date.parse(d.updated);
    const age = isFinite(at) ? Date.now() - at : 0;
    if (age > DEAD_MS) return false;
    // 100% do turno atual fica como "Concluído" ate o DEAD_MS: quem zera o
    // ciclo e a troca de turno (gate da %), nao o relogio.
    if (d.percent >= 100) return true;
    return d.percent > 0 || !!(d.task && d.task.trim());
  }

  // Estado "trabalhando" lido do proprio app (fallback DOM): aba da sessao
  // com status busy e botao de interromper/encerrar so visivel enquanto o
  // agente roda. So entra quando a API nao identificou a sessao.
  const STOP_RE =
    /^(Interromper|Encerrar comando|Cancelar script|Interrupt|Stop\b|Parar\b|Arrêter|Anhalten|Detener|Остановить|停止)/i;
  // estados da timeline que NAO sao trabalho (i18n session.timeline.status.*)
  const WAITING_RE = /^(Aguardando|Waiting|En attente|Warten|Esperando|In attesa|Ожидан|待機|等待)/i;
  // rotulo de trabalho em varios idiomas (session.timeline.status.working)
  const WORKING_RE = /^(Trabalhando|Working|Travaille|Arbeitet|Trabajando|Lavoro in corso|Работает)/i;
  let workingCache = false;
  let workingHit = null; // nome do detector que casou: entra no log do HUD
  let workingCacheAt = 0;

  function appWorking() {
    const now = Date.now();
    if (now - workingCacheAt < 300) return workingCache;
    workingCacheAt = now;
    workingHit = scanWorking();
    workingCache = workingHit !== null;
    return workingCache;
  }

  // visivel no layout: rejeita componente montado mas escondido (display:none)
  function elementLive(el) {
    try {
      if (!el || typeof el.getBoundingClientRect !== "function") return true;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    } catch (err) {
      return true;
    }
  }

  // Cada ramo e um sinal independente do app. O retorno e o NOME do detector
  // que casou (ou null): e o que permite dizer no renderer.log qual sinal
  // sustentou a palavra "Trabalhando" em vez de so true/false.
  function scanWorking() {
    if (typeof document.querySelector !== "function") return null;
    try {
      // aba da titlebar da sessao em execucao (ponto de busy)
      if (document.querySelector('[data-titlebar-tab][data-status="busy"]')) return "titlebar-busy";
      // pill de status da timeline: o proprio app monta [data-component=session-working]
      // so enquanto o agente roda (label "Trabalhando" no meio da conversa)
      const sw = document.querySelector('[data-component="session-working"]');
      if (sw && elementLive(sw) && !WAITING_RE.test((sw.textContent || "").trim())) return "session-working";
      // rotulo de status da timeline quando cai em outro componente
      const lbl = document.querySelector('[data-slot="timeline-status-label"]');
      if (lbl && WORKING_RE.test((lbl.textContent || "").trim())) return "timeline-label";
      // lane que envolve o rotulo: cobre o caso de o slot ter mudado de nome
      const lane = document.querySelector('[data-component="timeline-status-lane"]');
      if (lane && WORKING_RE.test((lane.textContent || "").trim())) return "timeline-lane";
      // etapa do checklist com spinner em rotacao: o app so marca active
      // enquanto aquela etapa esta sendo executada
      const step = document.querySelector('[data-kore-step="active"]');
      if (step && elementLive(step)) return "kore-step";
      // indicador "pensando" do app (pontilhado animado) no fluxo da timeline
      const think = document.querySelector(".kore-thinking");
      if (think && elementLive(think)) return "kore-thinking";
      // controle de parada (texto ou aria-label) so existe com o agente rodando;
      // o botao vermelho do composer e icone puro, pego pelo aria-label
      if (typeof document.querySelectorAll === "function") {
        const ctrls = document.querySelectorAll('button,[role="button"]');
        for (let i = 0; i < ctrls.length; i++) {
          const c = ctrls[i];
          const t = ((c && (c.textContent || (c.getAttribute && c.getAttribute("aria-label")))) || "").trim();
          if (t && t.length < 60 && STOP_RE.test(t)) return "stop-button";
        }
      }
    } catch (err) {
      return null;
    }
    return null;
  }

  // Checklist de tarefas do proprio app: o chip [data-kore-progress] mostra
  // "feitas/total" (ex.: 3/13). E a fonte de % quando o progress.json esta
  // zerado ou ausente e a API nao deu o numero.
  function checklistPct() {
    if (typeof document.querySelector !== "function") return null;
    try {
      const root = document.querySelector("[data-kore-progress]");
      const check = document.querySelector("[data-kore-progress] .kore-check");
      const total = document.querySelector("[data-kore-progress] .kore-total");
      // formatos do app: "3/13" (chip) ou "3 de 13" (i18n session.todo.label)
      const ratio = /(\d+)\s*(?:\/|de|of)\s*(\d+)/i;
      const nodes = [check, total, root];
      for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        if (!el) continue;
        const m = ratio.exec(el.textContent || "");
        if (!m) continue;
        const done = Number(m[1]);
        const tot = Number(m[2]);
        if (tot > 0 && done >= 0 && done <= tot) return Math.round((done * 100) / tot);
      }
      // formato em elementos separados: .kore-check = feitas, .kore-total = total
      const a = check ? parseInt(check.textContent, 10) : NaN;
      const b = total ? parseInt(total.textContent, 10) : NaN;
      if (isFinite(a) && isFinite(b) && b > 0 && a >= 0 && a <= b) return Math.round((a * 100) / b);
      // ultimo recurso: conta os passos do widget de tarefas do app
      // ([data-kore-step=done] / [data-kore-step]) quando o rotulo "X / Y"
      // nao esta em nenhum dos seletores acima
      if (typeof document.querySelectorAll === "function") {
        const steps = document.querySelectorAll("[data-kore-step]");
        if (steps && steps.length) {
          let done = 0;
          for (let i = 0; i < steps.length; i++) {
            const st = steps[i];
            const mark =
              st && typeof st.getAttribute === "function" ? st.getAttribute("data-kore-step") : st && st.dataset ? st.dataset.koreStep : "";
            if (mark === "done") done++;
          }
          return Math.round((done * 100) / steps.length);
        }
      }
    } catch (err) {
      return null;
    }
    return null;
  }

  // Hints de "pensando" no DOM do proprio app (i18n ui.sessionTurn.status:
  // "Pensando"/"Thinking"): o rotulo da timeline ou o pill de status mostram
  // o raciocinio enquanto o modelo ainda nao emitiu token no turno.
  const THINKING_RE = /^(Pensando|Thinking|Réfléchit|Nachdenken|Pensando en|Sto pensando|Думает|考え中)/i;
  let thinkHit = null;
  let thinkCacheAt = 0;

  function scanThinking() {
    if (typeof document.querySelector !== "function") return null;
    try {
      const lbl = document.querySelector('[data-slot="timeline-status-label"]');
      if (lbl && THINKING_RE.test((lbl.textContent || "").trim())) return "timeline-thinking";
      const sw = document.querySelector('[data-component="session-working"]');
      if (sw && elementLive(sw) && THINKING_RE.test((sw.textContent || "").trim())) return "working-thinking";
      const th = document.querySelector(".kore-thinking");
      if (th && elementLive(th)) return "kore-thinking";
    } catch (err) {
      return null;
    }
    return null;
  }

  function appThinking() {
    const now = Date.now();
    if (now - thinkCacheAt < 300) return thinkHit !== null;
    thinkCacheAt = now;
    thinkHit = scanThinking();
    return thinkHit !== null;
  }

  // Mensagem do assistente que pertence ao turno corrente (criada depois de
  // time.busy); mensagem anterior e historico do turno passado.
  function turnMessage(s) {
    const m = s && s.msg;
    if (!m) return null;
    const t = s.turn;
    if (!t || !t.startedAt) return m;
    return m.created && m.created >= t.startedAt - 2000 ? m : null;
  }

  // "Pensando" tem prioridade sobre a barra: o turno esta rodando e o agente
  // ainda nao produziu token nenhum na mensagem do turno (firstToken ausente,
  // sem tool rodando), ou o app mostra o rotulo de raciocinio no DOM.
  function isThinking(s) {
    if (!s || !s.running) return false;
    if (appThinking()) return true;
    const m = turnMessage(s);
    if (!m) return !!s.msgLoaded; // turno recem-aberto: ainda sem mensagem
    if (m.activity) return false; // tool rodando agora
    if (m.completed) return false;
    return !m.firstToken;
  }

  function thinkAvgText(s) {
    const avg = s && s.thinkAvg ? s.thinkAvg : 0;
    if (!avg) return "";
    return "~" + fmtDur(avg / 1000);
  }

  // Estimativa do turno enquanto o agente produz: tempo decorrido sobre a
  // duracao mediana dos turnos da sessao e passos entregues sobre a mediana
  // de passos por turno. A media das duas (quando existem) sobe ate 95%:
  // 100% so quando o turno termina de fato, e o arquivo/checklist explicitos
  // podem chegar a 99 enquanto rodam.
  function estimatePct(s, now) {
    const t = s && s.turn;
    if (!t || !t.startedAt) return null;
    const st = (s && s.stats) || { avgTurnMs: 0, avgSteps: 0, turns: 0 };
    const parts = [];
    if (st.avgTurnMs > 0) {
      const elapsed = Math.max(0, now - t.startedAt);
      parts.push(Math.min(95, (elapsed * 100) / st.avgTurnMs));
    }
    if (st.avgSteps > 0 && t.steps > 0) {
      parts.push(Math.min(95, (t.steps * 100) / st.avgSteps));
    }
    if (!parts.length) return null;
    let sum = 0;
    for (let i = 0; i < parts.length; i++) sum += parts[i];
    return Math.max(0, Math.min(95, Math.round(sum / parts.length)));
  }

  // Estado combinado (cache 300ms). A sessao da tela e a fonte primaria: o
  // turno pedido pelo usuario comeca em time.busy, produz (% do arquivo do
  // turno > checklist que mudou > estimativa por historico) e vira 100%
  // "Concluido" quando time.idle >= time.busy. Parado sem turno recente,
  // cai no progress.json compativel com a sessao; sem API, fallback DOM.
  let eff = { working: false, thinking: false, pct: null, src: "idle" };
  let effAt = 0;
  let thinkEdgeAt = 0;
  const samples = [];

  function noteSample(pct) {
    const last = samples[samples.length - 1];
    if (last && last.pct === pct) return;
    if (last && pct < last.pct) samples.length = 0; // reiniciou: zera a base
    samples.push({ t: Date.now(), pct: pct });
    if (samples.length > 30) samples.shift();
  }

  function fmtDur(secs) {
    if (secs < 60) return Math.max(1, Math.round(secs)) + "s";
    if (secs < 3600) return Math.round(secs / 60) + "min";
    const h = Math.floor(secs / 3600);
    const m = Math.round((secs % 3600) / 60);
    return h + "h" + String(m).padStart(2, "0");
  }

  // Tempo estimado, sempre que houver base: taxa real entre a amostra mais
  // antiga com % diferente e agora; sem movimento suficiente, o restante da
  // duracao mediana dos turnos da sessao; sem nenhuma das duas, analise.
  // Nao existe rotulo de "finalizando": 100% so com o turno entregue, e o
  // 99 enquanto roda mostra tempo estimado como qualquer outro numero.
  function etaText(pct) {
    if (pct !== null && pct >= 100) return "Concluído";
    if (pct !== null) {
      let base = null;
      for (let i = 0; i < samples.length; i++) {
        if (samples[i].pct !== pct) {
          base = samples[i];
          break;
        }
      }
      if (base) {
        const dpct = pct - base.pct;
        const dt = (Date.now() - base.t) / 1000;
        if (dpct > 0 && dt >= 5) {
          const secs = ((100 - pct) * dt) / dpct;
          if (isFinite(secs) && secs > 0) return "~" + fmtDur(secs);
        }
      }
    }
    // sem movimento: historico do turno (mediana de duracao) menos o decorrido
    const s = state.session;
    const turn = s && s.turn;
    const st = s && s.stats;
    if (eff.working && eff.src !== "done" && turn && turn.startedAt && st && st.avgTurnMs > 0) {
      const elapsed = Math.max(0, Date.now() - turn.startedAt);
      const left = Math.max(1, st.avgTurnMs - elapsed);
      return "~" + fmtDur(left / 1000);
    }
    return "analisando...";
  }

  function refreshEff(force) {
    const now = Date.now();
    if (!force && now - effAt < 300) return eff;
    effAt = now;
    const s = state.session;
    const apiKnown = !!(s && s.known && s.id && s.id !== RASCUNHO);
    const fileOk = producing();
    const filePct = fileOk && state.data && state.data.percent > 0 ? state.data.percent : null;
    const domPct = checklistPct();
    if (s && domPct !== null && s.id) s.checklistSeen = String(domPct);

    let out = { working: false, thinking: false, pct: null, src: "idle" };

    if (apiKnown && s.running) {
      const turn = s.turn;
      // primeira leitura do checklist no turno vira a BASE, nunca progresso:
      // o widget pode estar mostrando a lista do turno anterior (ex.: 98/100
      // parado) no instante em que o pedido novo comeca. So a mudanca depois
      // da base conta como trabalho produzido neste turno.
      if (turn && turn.checklistBase === null && domPct !== null) {
        turn.checklistBase = String(domPct);
      }
      // 1) progress.json do turno corrente: so conta se foi gravado depois do
      // inicio do turno ou mais novo que o arquivo existente quando o turno
      // comecou; valor herdado do turno anterior nunca vira % deste
      let turnFile = null;
      if (filePct !== null) {
        const at = Date.parse(state.data.updated);
        // turno sem time.busy (chave sintetica) nao tem inicio confiavel para
        // comparar: vale o arquivo recente da sessao, como antes
        const fresh =
          isFinite(at) &&
          (!turn ||
            !turn.fromBusy ||
            at >= turn.startedAt ||
            (turn.fileBaseAt > 0 && at > turn.fileBaseAt));
        if (fresh) turnFile = filePct;
      }
      if (isThinking(s)) {
        // agente raciocinando sem token: o slot mostra "Pensando... ~Xs"
        out = { working: true, thinking: true, pct: null, src: "think" };
      } else if (turnFile !== null) {
        // 100% no arquivo com o turno ainda rodando nao e entrega: segura em 99
        out = { working: true, thinking: false, pct: Math.min(99, turnFile), src: "file" };
      } else {
        // checklist do app so vale quando mudou desde o inicio do turno;
        // junto com a estimativa, vale o maior dos dois: a % nunca recua no
        // meio do turno e sobe conforme o trabalho e os passos aparecem
        const base = turn ? turn.checklistBase : null;
        const chg =
          base !== null && domPct !== null && domPct > 0 && domPct !== Number(base)
            ? Math.min(99, domPct)
            : null;
        const est = estimatePct(s, now);
        if (est === null && chg === null) {
          out = { working: true, thinking: false, pct: null, src: "session" };
        } else if (chg !== null && (est === null || chg >= est)) {
          out = { working: true, thinking: false, pct: chg, src: "checklist" };
        } else {
          out = { working: true, thinking: false, pct: est, src: "session" };
        }
      }
    } else if (apiKnown) {
      const turn = s.turn;
      if (turn && turn.ended && s.idleAt && now - s.idleAt <= DEAD_MS) {
        const outcome = s.outcome || "";
        const failed = outcome && !/^(succeeded|completed|success|ok)$/i.test(outcome);
        if (!failed) {
          // turno entregue de fato
          out = { working: true, thinking: false, pct: 100, src: "done" };
        } else if (filePct !== null && filePct < 100) {
          // turno encerrado com falha: nunca vira "Concluido"; o que houver
          // de progresso real do arquivo aparece sem o rotulo de entrega
          out = { working: true, thinking: false, pct: filePct, src: "file" };
        }
      } else if (filePct !== null) {
        out = { working: true, thinking: false, pct: filePct, src: "file" };
      }
    } else if (filePct !== null) {
      // API nao confirmou a sessao: arquivo recente ainda vale
      out = { working: true, thinking: false, pct: filePct, src: "file" };
    } else if (appWorking()) {
      out = domPct !== null
        ? { working: true, thinking: false, pct: domPct, src: "checklist" }
        : { working: true, thinking: false, pct: null, src: "dom" };
    }

    eff = out;
    if (!eff.working) {
      samples.length = 0;
    } else if (eff.pct !== null && eff.src !== "done") {
      noteSample(eff.pct);
    }
    return eff;
  }

  // Dentro de uma sessao: a tela na sessao (titlebar/navegacao da lara) e o
  // sinal primario; os demais so existem na vista de sessao e cobrem o caso
  // em que o seletor ainda nao montou (timeline e pill de status ja visiveis).
  function inSession() {
    if (typeof document.querySelector !== "function") return false;
    try {
      if (naTela()) return true;
      return !!(
        document.querySelector(".session-header-layout") ||
        document.querySelector('[data-component="session-working"]') ||
        document.querySelector('[data-slot="timeline-status-label"]')
      );
    } catch (err) {
      return false;
    }
  }

  // ---------------- diagnostico do botao atualizar ----------------

  // Descreve um elemento para o log: tag, id/classe e os atributos data-/aria-,
  // mais a cadeia de ancestrais. E o que transforma "nao detectou" em "o app
  // escreveu o rotulo em X".
  function describeEl(el) {
    if (!el) return null;
    try {
      const bits = [];
      if (el.id) bits.push("#" + el.id);
      const cls = typeof el.className === "string" ? el.className.trim() : "";
      if (cls) bits.push("." + cls.split(/\s+/).slice(0, 3).join("."));
      const attrs = el.attributes;
      if (attrs && typeof attrs.length === "number") {
        for (let i = 0; i < attrs.length && bits.length < 6; i++) {
          const a = attrs[i];
          if (a && /^(data-|aria-)/.test(a.name || "")) bits.push("[" + a.name + "=" + a.value + "]");
        }
      }
      const chain = [];
      let p = el.parentElement;
      for (let i = 0; p && i < 4; i++, p = p.parentElement) {
        const tag = (p.tagName || "?").toLowerCase();
        const pid = p.id ? "#" + p.id : "";
        const pcls =
          !p.id && typeof p.className === "string" && p.className.trim()
            ? "." + p.className.trim().split(/\s+/)[0]
            : "";
        chain.push(tag + pid + pcls);
      }
      return {
        text: String(el.textContent || "").trim().slice(0, 60),
        sel: (el.tagName || "?").toLowerCase() + (bits.length ? " " + bits.join("") : ""),
        path: chain.join(" < "),
      };
    } catch (err) {
      return null;
    }
  }

  // Onde no DOM o app escreveu o rotulo de trabalho ("Trabalhando"/"Working").
  // So folhas de texto: um pai tambem herdaria o texto e geraria falso positivo.
  function workingTextHits(limit) {
    const out = [];
    if (typeof document.querySelectorAll !== "function") return out;
    let all;
    try {
      all = document.querySelectorAll("*");
    } catch (err) {
      return out;
    }
    const max = limit || 5;
    for (let i = 0; i < all.length && out.length < max; i++) {
      const el = all[i];
      if (!el || (el.children && el.children.length)) continue;
      const t = String(el.textContent || "").trim();
      if (!t || t.length >= 40 || !WORKING_RE.test(t)) continue;
      out.push(describeEl(el));
    }
    return out;
  }

  // Relatorio entregue ao clique de atualizar e escrito no renderer.log: qual
  // sessao esta na tela, o que a API respondeu (rodando/ativa/titulo/ultima
  // mensagem), qual detector DOM casou e em que estado esta o progress.json.
  function diagnose() {
    const gate = inSession();
    const id = state.session ? state.session.id : naTela();
    const hit = scanWorking(); // sem cache: e o estado de agora
    workingHit = hit;
    const texts = workingTextHits(5);
    const s = state.session || {};
    const rep = {
      gate: gate,
      sessionId: id,
      session: {
        id: s.id || "",
        title: s.title || "",
        running: !!s.running,
        known: !!s.known,
        stale: !!s.stale,
        outcome: s.outcome || "",
        busyAt: s.busyAt || 0,
        idleAt: s.idleAt || 0,
        thinkAvg: s.thinkAvg || 0,
        stats: s.stats || null,
        turn: s.turn
          ? {
              key: s.turn.key,
              startedAt: s.turn.startedAt,
              steps: s.turn.steps || 0,
              ended: !!s.turn.ended,
              checklistBase: s.turn.checklistBase,
            }
          : null,
        active: Array.isArray(s.active) ? s.active.slice(0, 8) : [],
        error: s.error || "",
        msg: s.msg || null,
      },
      hit: hit,
      thinkHit: thinkHit,
      text: texts,
      progress: {
        status: state.status,
        percent: state.data ? state.data.percent : null,
        sessionId: state.data ? state.data.sessionId || "" : "",
        ageMs: state.data && state.data.updated ? Date.now() - Date.parse(state.data.updated) : null,
      },
      eff: { working: eff.working, thinking: !!eff.thinking, pct: eff.pct, src: eff.src },
    };
    logDiagForce(
      "atualizar: gate=" +
        gate +
        " tela=" +
        (id || "nenhuma") +
        " rodando=" +
        rep.session.running +
        " stale=" +
        rep.session.stale +
        " titulo=" +
        JSON.stringify(rep.session.title) +
        " eff=" +
        rep.eff.working +
        "/" +
        rep.eff.thinking +
        "/" +
        rep.eff.pct +
        "/" +
        rep.eff.src +
        " turno=" +
        (rep.session.turn ? rep.session.turn.steps + " passos" : "-") +
        " outcome=" +
        (rep.session.outcome || "-")
    );
    logDiagForce(
      "atualizar: ativas=[" +
        rep.session.active.join(",") +
        "] erro=" +
        (rep.session.error || "nenhum") +
        " msg=" +
        (rep.session.msg ? rep.session.msg.id : "nenhuma") +
        " completed=" +
        (rep.session.msg ? rep.session.msg.completed : "-") +
        " tool=" +
        (rep.session.msg ? rep.session.msg.activity || rep.session.msg.toolName || "nenhuma" : "-") +
        " status=" +
        (rep.session.msg ? rep.session.msg.toolStatus || "-" : "-")
    );
    logDiagForce(
      "atualizar: progress status=" +
        rep.progress.status +
        " percent=" +
        rep.progress.percent +
        " sessionId=" +
        (rep.progress.sessionId || "-")
    );
    if (!texts.length) logDiagForce("atualizar: rotulo Trabalhando/Working nao encontrado no DOM");
    for (let i = 0; i < texts.length; i++) {
      const t = texts[i];
      logDiagForce("atualizar: rotulo em " + t.sel + (t.path ? " (anc: " + t.path + ")" : "") + ' texto="' + t.text + '"');
    }
    return rep;
  }

  // Botao de atualizar do HUD: solta todos os caches (eff, working, sessao,
  // mensagem, backoff, posicao, rastro de log), religa o poll caso a cadeia de
  // ticks tenha morrido, refaz a leitura na hora e emite o diagnostico.
  async function hardRefresh() {
    effAt = 0;
    workingCacheAt = 0;
    workingHit = null;
    thinkCacheAt = 0;
    thinkHit = null;
    msgCacheAt = 0;
    lastPosAt = 0;
    lastHudDiagAt = 0;
    samples.length = 0;
    state.delay = POLL_DOCK_MS;
    hudMode = "";
    if (state.session) {
      state.session.checkedAt = 0;
      state.session.histAt = 0;
    }
    try {
      await tick(true);
    } catch (err) {
      logDiagForce("atualizar: tick falhou " + (err && err.message ? err.message : "desconhecida"));
    }
    refreshEff(true);
    const rep = diagnose();
    paintHud();
    return rep;
  }

  function positionHud() {
    if (!hud || typeof document.querySelectorAll !== "function") return;
    const session = inSession();
    hud.style.display = session ? "" : "none";
    if (!session) return;
    const heads = document.querySelectorAll(".session-header-layout");
    let rect = null;
    for (const h of heads) {
      const b = h.getBoundingClientRect();
      if (b.width > 40 && b.height > 0 && b.top >= 0) {
        rect = b;
        break;
      }
    }
    if (rect) {
      hud.style.top = Math.round(rect.bottom + 10) + "px";
      hud.style.left = Math.round(rect.left + 14) + "px";
    } else {
      // sem medicao do cabecalho: abaixo da titlebar, apos a sidebar
      hud.style.top = "98px";
      hud.style.left = "279px";
    }
  }

  // Reposiciona com throttle: o header da sessao pode montar depois do plugin
  // (tela inicial -> sessao) e o HUD ficaria fora do lugar se so fosse
  // posicionado na criacao.
  let lastPosAt = 0;
  function maybeReposition() {
    const now = Date.now();
    if (now - lastPosAt < 500) return;
    lastPosAt = now;
    positionHud();
  }

  const IDLE_TEXT = "Nada sendo produzido.";
  const BAR_HTML =
    '<span class="kpr-hud-track"><i class="kpr-hud-fill"></i></span>' +
    '<span class="kpr-hud-pct"></span><span class="kpr-hud-eta"></span>';
  // Pensando: mesmo slot, sem barra (nao ha progresso numerico enquanto o
  // modelo raciocina); volta a barra quando o turno comeca a produzir.
  const THINK_HTML = '<span class="kpr-hud-pct"></span><span class="kpr-hud-eta"></span>';

  let lastHudDiagAt = 0;

  // Botao de atualizar dentro do proprio HUD. O clique para o bubbling (nao
  // abre o painel) e dispara a reanalise completa. Recriado a cada troca de
  // modo porque textContent/innerHTML apagam os filhos do slot.
  function ensureHudButton() {
    if (!hud) return;
    try {
      if (hudBtn && typeof hud.contains === "function" && hud.contains(hudBtn)) return;
      if (!hudBtn) {
        hudBtn = document.createElement("button");
        hudBtn.type = "button";
        hudBtn.className = "kpr-hud-refresh";
        hudBtn.setAttribute("data-kpr", "hud-refresh");
        hudBtn.setAttribute("aria-label", "Atualizar");
        hudBtn.title = "Atualizar: refaz a leitura e a analise do trabalho";
        hudBtn.addEventListener("click", (event) => {
          if (event && typeof event.stopPropagation === "function") event.stopPropagation();
          return hardRefresh();
        });
      }
      hud.appendChild(hudBtn);
    } catch (err) {
      // sem botao: o clique no HUD continua abrindo o painel
    }
  }

  function paintHud() {
    if (!document.body) return;
    const attached =
      hud && typeof document.body.contains === "function" ? document.body.contains(hud) : !!hud;
    if (!hud || !attached) {
      hud = document.createElement("div");
      hud.id = "kpr-hud";
      hud.setAttribute("role", "status");
      hud.title = "Kore Progress - clique para abrir o painel";
      hud.addEventListener("click", openPanel);
      document.body.appendChild(hud);
      lastPosAt = 0;
      hudMode = "";
      positionHud();
    }
    maybeReposition();

    // fora de sessao o slot inteiro some: nem mensagem nem barra
    const session = inSession();
    hud.style.display = session ? "" : "none";
    if (!session) return;

    const e = refreshEff();
    const s = state.session || {};
    hud.setAttribute("data-live", e.working || e.thinking ? "1" : "0");
    hud.setAttribute("data-src", e.src);
    hud.setAttribute("data-thinking", e.thinking ? "1" : "0");
    if (s.id) hud.setAttribute("data-session", s.id);

    // slot unico: "Pensando... ~Xs" enquanto o agente raciocina, barra de %
    // quando ha producao, mensagem de ociosidade quando nao ha. Um substitui
    // o outro no mesmo lugar, nunca os dois juntos.
    const mode = e.thinking ? "think" : e.working ? "bar" : "msg";
    if (mode !== hudMode) {
      hudMode = mode;
      // texto antes do html: limpa o slot inteiro no DOM real (e mantem o
      // textContent coerente com o innerHTML em qualquer mock)
      hud.textContent = "";
      hud.innerHTML = mode === "bar" ? BAR_HTML : mode === "think" ? THINK_HTML : "";
    }
    if (mode === "msg") {
      if (hud.textContent !== IDLE_TEXT) hud.textContent = IDLE_TEXT;
    } else if (mode === "think") {
      const q = typeof hud.querySelector === "function" ? hud.querySelector.bind(hud) : null;
      const pctEl = q ? q(".kpr-hud-pct") : null;
      const etaEl = q ? q(".kpr-hud-eta") : null;
      const avg = thinkAvgText(s);
      if (pctEl && pctEl.textContent !== "Pensando...") pctEl.textContent = "Pensando...";
      if (etaEl && etaEl.textContent !== avg) etaEl.textContent = avg;
    } else {
      const q = typeof hud.querySelector === "function" ? hud.querySelector.bind(hud) : null;
      const fill = q ? q(".kpr-hud-fill") : null;
      const pctEl = q ? q(".kpr-hud-pct") : null;
      const etaEl = q ? q(".kpr-hud-eta") : null;
      const show = e.pct === null ? 0 : e.src === "done" ? 100 : shownPct;
      const pctText = e.pct === null ? "Trabalhando" : show + "%";
      const eta = etaText(e.pct);
      if (fill) fill.style.width = show + "%";
      if (pctEl && pctEl.textContent !== pctText) pctEl.textContent = pctText;
      if (etaEl && etaEl.textContent !== eta) etaEl.textContent = eta;
    }

    // botao de atualizar por ultimo: as trocas de texto/html do slot apagam os
    // filhos, entao ele e garantido depois de todo repaint
    ensureHudButton();

    // rastro no renderer.log: e o que permite conferir a deteccao no app real
    const now = Date.now();
    if (now - lastHudDiagAt > 2000) {
      lastHudDiagAt = now;
      logDiag(
        "hud tela=" +
          (s.id || "-") +
          " session=" +
          session +
          " rodando=" +
          !!s.running +
          " working=" +
          e.working +
          " thinking=" +
          !!e.thinking +
          " pct=" +
          e.pct +
          " src=" +
          e.src +
          " turno=" +
          (s.turn ? s.turn.steps || 0 : "-") +
          " busy=" +
          (s.busyAt || 0) +
          " idle=" +
          (s.idleAt || 0) +
          " via=" +
          (e.thinking ? thinkHit || "api" : workingHit || "nenhum")
      );
    }
  }

  // Contador independente do poll: sobe/desce de 1 em 1 ate o alvo do
  // progress.json, para a % acompanhar a producao desde o 0 sem saltos.
  function startCounter() {
    if (counterTimer) return;
    counterTimer = setInterval(() => {
      const e = refreshEff();
      if (e.src === "done") shownPct = 100;
      else {
        const target = e.pct !== null ? e.pct : 0;
        if (shownPct !== target) shownPct += shownPct < target ? 1 : -1;
      }
      // repinta sempre: o slot troca entre barra e mensagem conforme o estado
      paintHud();
    }, 55);
  }

  function bootUi() {
    paintHud();
    startCounter();
  }
  if (document.body) bootUi();
  else document.addEventListener("DOMContentLoaded", bootUi, { once: true });

  const onKey = (event) => {
    if (event.key !== "Escape" || !panel) return;
    event.preventDefault();
    closePanel();
  };
  window.addEventListener("keydown", onKey);

  const cleanup = () => {
    if (state.timer) clearTimeout(state.timer);
    if (counterTimer) clearInterval(counterTimer);
    window.removeEventListener("keydown", onKey);
    closePanel();
    if (hud) hud.remove();
    hud = null;
    hudMode = "";
    window.__koreProgressMounted = false;
  };
  if (Kore && typeof Kore.registerCleanup === "function") Kore.registerCleanup(cleanup);

  paint();
  refreshNow();
})();
