// Kore plugin: kore-progress. Barra de progresso do trabalho em tempo real.
// Fonte do dado: data/progress.json gravado pelo agente, lido pela API fs do
// servidor local (GET /api/fs/read/<path>), com descoberta de base igual ao
// jailbreak/kore-agent-pack: location.origin, Kore.apiBase, resource timing,
// storageSnapshot do Electron e o default 127.0.0.1:4096, filtrados por /api/info.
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
  const BACKOFF_MAX_MS = 8000;

  let panel = null;
  let hud = null;
  let hudMode = "";
  let counterTimer = null;
  let shownPct = 0;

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

  function resourceUrls() {
    const found = [];
    try {
      const entries = performance.getEntriesByType("resource") || [];
      for (let i = 0; i < entries.length; i++) {
        const name = entries[i] && entries[i].name;
        if (!name) continue;
        try {
          const parsed = new URL(name);
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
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

    try {
      if (location.protocol === "http:" || location.protocol === "https:") {
        acceptCandidate(location.origin, out, seen);
      }
    } catch (err) {
      // sem location
    }
    if (Kore && typeof Kore.apiBase === "string") acceptCandidate(Kore.apiBase, out, seen);

    const stored = await snapshotUrls();
    for (let i = 0; i < stored.length; i++) acceptCandidate(stored[i], out, seen);

    const resources = resourceUrls();
    for (let i = 0; i < resources.length; i++) acceptCandidate(resources[i], out, seen);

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

  // Ordem de credencial no fetch: sem nada (evita cookie/Basic proprios do
  // browser, unica diferenca conhecida entre o 404 do renderer e o 401/200
  // medido de fora), depois a credencial do browser, depois a de Kore.apiBase.
  function authAttempts() {
    const out = [{ credentials: "omit" }, { credentials: "include" }];
    const basic = basicFromApiBase();
    if (basic) out.push({ credentials: "omit", headers: { Authorization: basic } });
    return out;
  }

  async function fetchWithFallback(url) {
    const attempts = authAttempts();
    let last = null;
    for (let i = 0; i < attempts.length; i++) {
      let res;
      try {
        res = await fetch(url, attempts[i]);
      } catch (err) {
        last = { error: err };
        continue;
      }
      // so troca de estrategia quando a atual e claramente recusada
      if (res.status !== 401 && res.status !== 403 && res.status !== 404) {
        return { res: res, attempt: i };
      }
      last = { res: res, attempt: i };
      if (i === attempts.length - 1) return last;
    }
    return last;
  }

  async function probeBase(base) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    try {
      const res = await fetch(base + "/api/info", { signal: controller.signal, credentials: "omit" });
      if (!res || !res.ok) return null;
      const info = await res.json();
      if (!info || typeof info.version !== "string") return null;
      if (!info.paths || typeof info.paths.tmp !== "string") return null;
      return base;
    } catch (err) {
      return null;
    } finally {
      clearTimeout(timer);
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
    const got = await fetchWithFallback(url);
    if (!got || got.error || !got.res) {
      state.status = "error";
      state.message =
        "Falha de rede: " +
        (got && got.error && got.error.message ? got.error.message : "desconhecida");
      logDiag("fs/read rede falhou: " + state.message);
      return;
    }
    const res = got.res;
    logDiag("fs/read base=" + base + " attempt=" + got.attempt + " status=" + res.status);
    if (res.status === 404) {
      // o install.mjs sempre cria data/progress.json: 404 aqui e recusa do
      // servidor (mesmo caso do 401), nao ausencia de arquivo. Tratar como
      // "sem tarefa" escondia a falha de leitura.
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

  async function tick() {
    try {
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
    tick();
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
    if (state.status === "loading") return { cls: "kp-load", text: "lendo..." };
    if (state.status === "empty") return { cls: "kp-idle", text: "sem tarefa" };
    if (state.status === "auth") return { cls: "kp-bad", text: "sem sessao" };
    if (state.status === "error") return { cls: "kp-bad", text: "erro" };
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
    q('[data-kpr="task"]').textContent = data && data.task ? data.task : "Nenhuma tarefa ativa";
    q('[data-kpr="label"]').textContent =
      state.status === "ok"
        ? data.label || (pct === null ? "" : pct + "% concluido")
        : state.message || "Aguardando o agente gravar progress.json.";
    q('[data-kpr="age"]').textContent =
      state.status === "ok" && data ? "atualizado " + ageText(data.updated) : "sem dado novo";

    const steps = data && data.steps && data.steps.length ? data.steps : [];
    const stepsEl = q('[data-kpr="steps"]');
    stepsEl.hidden = steps.length === 0;
    stepsEl.innerHTML = steps.length
      ? steps
          .map(
            (s) =>
              '<li><span class="kpr-step-name">' +
              esc(s.name || "etapa") +
              '</span><span class="kpr-step-pct">' +
              s.percent +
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
      '      <div class="kpr-sub">data/progress.json gravado pelo agente</div>',
      '    </div>',
      '    <button type="button" class="kpr-close" data-kpr="close" aria-label="Fechar">X</button>',
      "  </header>",
      '  <div class="kpr-hero">',
      '    <div class="kpr-pct" data-kpr="pct">--</div>',
      '    <div class="kpr-track"><div class="kpr-fill" data-kpr="fill" style="width:0%"></div></div>',
      '    <div class="kpr-meta">',
      '      <span class="kpr-status" data-kpr="status">lendo...</span>',
      '      <span class="kpr-age" data-kpr="age">sem dado novo</span>',
      "    </div>",
      "  </div>",
      '  <div class="kpr-body">',
      '    <div class="kpr-task" data-kpr="task">Nenhuma tarefa ativa</div>',
      '    <div class="kpr-label" data-kpr="label">Aguardando o agente gravar progress.json.</div>',
      '    <ul class="kpr-steps" data-kpr="steps" hidden></ul>',
      "  </div>",
      '  <footer class="kpr-foot">',
      '    <span class="kpr-path" data-kpr="path"></span>',
      '    <span class="kpr-right">',
      '      <span data-kpr="interval"></span>',
      '      <button type="button" class="kpr-btn" data-kpr="now">Atualizar</button>',
      "    </span>",
      "  </footer>",
      "</section>",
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

  function producing() {
    if (state.status !== "ok" || !state.data) return false;
    const d = state.data;
    const at = Date.parse(d.updated);
    const age = isFinite(at) ? Date.now() - at : 0;
    if (age > DEAD_MS) return false;
    if (d.percent >= 100) return age <= STALE_MS;
    return d.percent > 0 || !!(d.task && d.task.trim());
  }

  // Estado "trabalhando" lido do proprio app: aba da sessao com status busy e
  // botao de interromper/encerrar so visivel enquanto o agente roda. Cobre o
  // caso em que o progress.json ainda nao foi escrito.
  const STOP_RE =
    /^(Interromper|Encerrar comando|Cancelar script|Interrupt|Stop\b|Parar\b|Arrêter|Anhalten|Detener|Остановить|停止)/i;
  // estados da timeline que NAO sao trabalho (i18n session.timeline.status.*)
  const WAITING_RE = /^(Aguardando|Waiting|En attente|Warten|Esperando|In attesa|Ожидан|待機|等待)/i;
  // rotulo de trabalho em varios idiomas (session.timeline.status.working)
  const WORKING_RE = /^(Trabalhando|Working|Travaille|Arbeitet|Trabajando|Lavoro in corso|Работает)/i;
  let workingCache = false;
  let workingCacheAt = 0;

  function appWorking() {
    const now = Date.now();
    if (now - workingCacheAt < 300) return workingCache;
    workingCacheAt = now;
    workingCache = scanWorking();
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

  function scanWorking() {
    if (typeof document.querySelector !== "function") return false;
    try {
      // aba da titlebar da sessao em execucao (ponto de busy)
      if (document.querySelector('[data-titlebar-tab][data-status="busy"]')) return true;
      // pill de status da timeline: o proprio app monta [data-component=session-working]
      // so enquanto o agente roda (label "Trabalhando" no meio da conversa)
      const sw = document.querySelector('[data-component="session-working"]');
      if (sw && elementLive(sw) && !WAITING_RE.test((sw.textContent || "").trim())) return true;
      // rotulo de status da timeline quando cai em outro componente
      const lbl = document.querySelector('[data-slot="timeline-status-label"]');
      if (lbl && WORKING_RE.test((lbl.textContent || "").trim())) return true;
      // etapa do checklist com spinner em rotacao: o app so marca active
      // enquanto aquela etapa esta sendo executada
      const step = document.querySelector('[data-kore-step="active"]');
      if (step && elementLive(step)) return true;
      // indicador "pensando" do app (pontilhado animado) no fluxo da timeline
      const think = document.querySelector(".kore-thinking");
      if (think && elementLive(think)) return true;
      // controle de parada (texto ou aria-label) so existe com o agente rodando;
      // o botao vermelho do composer e icone puro, pego pelo aria-label
      if (typeof document.querySelectorAll === "function") {
        const ctrls = document.querySelectorAll('button,[role="button"]');
        for (let i = 0; i < ctrls.length; i++) {
          const c = ctrls[i];
          const t = ((c && (c.textContent || (c.getAttribute && c.getAttribute("aria-label")))) || "").trim();
          if (t && t.length < 60 && STOP_RE.test(t)) return true;
        }
      }
    } catch (err) {
      return false;
    }
    return false;
  }

  // Checklist de tarefas do proprio app: o chip [data-kore-progress] mostra
  // "feitas/total" (ex.: 3/13). E a fonte de % quando o progress.json esta
  // zerado ou ausente mas a sessao esta rodando.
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
    } catch (err) {
      return null;
    }
    return null;
  }

  // Estado combinado (cache 300ms), fonte de % em prioridade: checklist do
  // app quando ele esta rodando, senao o progress.json.
  let eff = { working: false, pct: null, src: "idle" };
  let effAt = 0;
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

  // Tempo estimado: taxa media entre a amostra mais antiga com % diferente e
  // agora. Sem movimento ainda, fica na fase de analise.
  function etaText(pct) {
    if (pct >= 100) return "concluído";
    let base = null;
    for (let i = 0; i < samples.length; i++) {
      if (samples[i].pct !== pct) {
        base = samples[i];
        break;
      }
    }
    if (!base) return "analisando...";
    const dpct = pct - base.pct;
    const dt = (Date.now() - base.t) / 1000;
    if (dpct <= 0 || dt < 5) return "analisando...";
    const secs = ((100 - pct) * dt) / dpct;
    if (!isFinite(secs) || secs <= 0) return "analisando...";
    return "~" + fmtDur(secs);
  }

  function refreshEff(force) {
    const now = Date.now();
    if (!force && now - effAt < 300) return eff;
    effAt = now;
    const app = appWorking();
    const file = producing();
    let pct = null;
    let src = "idle";
    // prioridade: progress.json com % real > checklist do app > % zerada do arquivo
    if (file && state.data.percent > 0) {
      pct = state.data.percent;
      src = "file";
    }
    if (pct === null && app) {
      const dom = checklistPct();
      if (dom !== null) {
        pct = dom;
        src = "dom";
      }
    }
    // % zerada nao e progresso: com trabalho mas sem numero, a barra mostra a
    // fase "Trabalhando" em vez de um 0% enganoso
    if (pct === null && file && state.data.percent > 0) {
      pct = state.data.percent;
      src = "file";
    }
    const working = app || file;
    if (!working) {
      eff = { working: false, pct: null, src: "idle" };
      samples.length = 0;
    } else {
      eff = { working: true, pct: pct, src: pct !== null ? src : file ? "file" : "app" };
      if (pct !== null) noteSample(pct);
    }
    return eff;
  }

  // Dentro de uma sessao: o cabecalho da sessao e o sinal primario; os outros
  // dois so existem na vista de sessao e cobrem o caso em que o cabecalho
  // ainda nao montou (timeline e pill de status ja visiveis).
  function inSession() {
    if (typeof document.querySelector !== "function") return false;
    try {
      return !!(
        document.querySelector(".session-header-layout") ||
        document.querySelector('[data-component="session-working"]') ||
        document.querySelector('[data-slot="timeline-status-label"]')
      );
    } catch (err) {
      return false;
    }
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

  let lastHudDiagAt = 0;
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
    hud.setAttribute("data-live", e.working ? "1" : "0");
    hud.setAttribute("data-src", e.src);

    // slot unico: barra de % quando ha producao, mensagem quando nao ha.
    // Um substitui o outro no mesmo lugar, nunca os dois juntos.
    const mode = e.working ? "bar" : "msg";
    if (mode !== hudMode) {
      hudMode = mode;
      // texto antes do html: limpa o slot inteiro no DOM real (e mantem o
      // textContent coerente com o innerHTML em qualquer mock)
      hud.textContent = "";
      hud.innerHTML = mode === "bar" ? BAR_HTML : "";
    }
    if (mode === "msg") {
      if (hud.textContent !== IDLE_TEXT) hud.textContent = IDLE_TEXT;
    } else {
      const q = typeof hud.querySelector === "function" ? hud.querySelector.bind(hud) : null;
      const fill = q ? q(".kpr-hud-fill") : null;
      const pctEl = q ? q(".kpr-hud-pct") : null;
      const etaEl = q ? q(".kpr-hud-eta") : null;
      const pctText = e.pct === null ? "Trabalhando" : shownPct + "%";
      const eta = e.pct === null ? "analisando..." : etaText(e.pct);
      if (fill) fill.style.width = (e.pct === null ? 0 : shownPct) + "%";
      if (pctEl && pctEl.textContent !== pctText) pctEl.textContent = pctText;
      if (etaEl && etaEl.textContent !== eta) etaEl.textContent = eta;
    }

    // rastro no renderer.log: e o que permite conferir a deteccao no app real
    const now = Date.now();
    if (now - lastHudDiagAt > 2000) {
      lastHudDiagAt = now;
      logDiag("hud session=" + session + " working=" + e.working + " pct=" + e.pct + " src=" + e.src);
    }
  }

  // Contador independente do poll: sobe/desce de 1 em 1 ate o alvo do
  // progress.json, para a % acompanhar a producao desde o 0 sem saltos.
  function startCounter() {
    if (counterTimer) return;
    counterTimer = setInterval(() => {
      const e = refreshEff();
      const target = e.pct !== null ? e.pct : 0;
      if (shownPct !== target) shownPct += shownPct < target ? 1 : -1;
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
