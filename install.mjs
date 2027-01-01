#!/usr/bin/env node
// Instalador do kore-progress: copia a pasta do plugin para
// %LOCALAPPDATA%\Kore\plugins\<id> (ou --dest) e mescla a entrada em
// _installed.json sem apagar plugins de terceiros. Idempotente.
// Uso:
//   node install.mjs                       # instala este plugin (vivo)
//   node install.mjs --dest C:\temp\pl     # teste sem tocar na instalacao viva
//   node install.mjs --remove              # remove este plugin
//   node install.mjs --remove --dest C:\temp\pl
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ID = "kore-progress";
const LIVE_ROOT = join(process.env.LOCALAPPDATA || "", "Kore", "plugins");

function parseArgs(argv) {
  const args = { dest: null, remove: false, id: ID };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dest") args.dest = argv[++i] || null;
    else if (a === "--remove") args.remove = true;
    else if (a === "--id") args.id = argv[++i] || ID;
    else if (a === "--help" || a === "-h") {
      console.log("uso: node install.mjs [--dest <pasta>] [--remove] [--id <id>]");
      process.exit(0);
    } else {
      console.error(`argumento desconhecido: ${a}`);
      process.exit(2);
    }
  }
  if (!args.dest && !LIVE_ROOT) {
    console.error("LOCALAPPDATA indefinido; use --dest <pasta>.");
    process.exit(2);
  }
  args.root = args.dest ? resolve(args.dest) : LIVE_ROOT;
  return args;
}

function readJson(path, fallback) {
  try {
    // strip de BOM: _installed.json escrito por PowerShell/UTF-8 pode trazer
    // \uFEFF e quebraria o parse, fazendo o merge descartar plugins de terceiros.
    const raw = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const manifest = readJson(join(HERE, "kore.json"), null);
  if (!manifest || manifest.id !== ID) {
    console.error(`kore.json invalido ou id diferente de ${ID}.`);
    process.exit(1);
  }
  if (args.id !== ID) {
    console.error(`este instalador so instala ${ID} (pedido: ${args.id}).`);
    process.exit(1);
  }

  const target = join(args.root, ID);
  const regPath = join(args.root, "_installed.json");

  if (args.remove) {
    const hadFolder = existsSync(target);
    rmSync(target, { recursive: true, force: true });
    const reg = readJson(regPath, {});
    const hadEntry = Object.prototype.hasOwnProperty.call(reg, ID);
    if (hadEntry) {
      delete reg[ID];
      writeFileSync(regPath, JSON.stringify(reg, null, 2) + "\n", "utf8");
    }
    console.log(
      `removido: pasta=${hadFolder ? "sim" : "nao"} entrada=${hadEntry ? "sim" : "nao"} em ${regPath}`
    );
    return;
  }

  const srcFiles = [
    "kore.json",
    "index.js",
    "style.css",
    "README.md",
    "install.mjs",
    "data/progress.json",
  ];
  for (const rel of srcFiles) {
    if (!existsSync(join(HERE, rel))) {
      console.error(`arquivo ausente no projeto: ${rel}`);
      process.exit(1);
    }
  }

  mkdirSync(args.root, { recursive: true });

  // registro existente e intocavel: ler ANTES de tocar na pasta e abortar se
  // nao parsear, em vez de sobrescrever e perder plugins de terceiros.
  let reg = {};
  if (existsSync(regPath)) {
    reg = readJson(regPath, null);
    if (!reg || typeof reg !== "object" || Array.isArray(reg)) {
      console.error(`_installed.json ilegivel em ${regPath}; nada foi alterado.`);
      process.exit(1);
    }
  }

  rmSync(target, { recursive: true, force: true });
  const hereNorm = HERE.replace(/\\/g, "/");
  cpSync(HERE, target, {
    recursive: true,
    filter: (src) => {
      const base = src.replace(/\\/g, "/").split("/").pop();
      if (base === ".git" || base === "node_modules") return false;
      const rel = src.replace(/\\/g, "/").slice(hereNorm.length).replace(/^\//, "");
      if (!rel) return true; // a propria pasta do projeto
      if (srcFiles.includes(rel)) return true; // arquivo do manifesto
      // diretorio que contem algum arquivo do manifesto (ex.: data/)
      return srcFiles.some((f) => f.startsWith(rel + "/"));
    },
  });

  reg[ID] = {
    id: ID,
    name: manifest.name,
    version: manifest.version,
    author: manifest.author,
    description: manifest.description,
    category: manifest.category || "utilities",
    entry_js: manifest.entry_js || "index.js",
    entry_css: manifest.entry_css || "style.css",
    permissions: manifest.permissions || [],
    repo: manifest.repo || "",
    branch: manifest.branch || "main",
    enabled: true,
    installed_at: reg[ID] && reg[ID].installed_at ? reg[ID].installed_at : Math.floor(Date.now() / 1000),
  };
  writeFileSync(regPath, JSON.stringify(reg, null, 2) + "\n", "utf8");

  let bytes = 0;
  let files = 0;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        files++;
        bytes += statSync(full).size;
      }
    }
  };
  walk(target);
  console.log(`instalado: ${target}`);
  console.log(`arquivos=${files} bytes=${bytes}`);
  console.log(`registro: ${regPath} (chaves=${Object.keys(reg).length})`);
}

main();
