# Kore Progress

Porcentagem de progresso do trabalho em tempo real dentro do Kore: um unico slot
no canto superior esquerdo, embaixo do cabecalho da sessao, que alterna entre a
barra de % (com tempo estimado) e a mensagem de ociosidade — clique nele para
abrir o painel com barra, etapa, carimbo de atualizacao e historico de etapas.

## Como funciona

O agente (eu) grava `data/progress.json` no comeco e em cada marco da tarefa.
O plugin faz poll desse arquivo pela API de filesystem do servidor local e
atualiza a barra a cada 1 s com o painel aberto, 2 s com ele fechado.

Leitura: `GET http://127.0.0.1:<porta>/api/fs/read/<path URL-encoded>`.
A base e descoberta no runtime (mesmo caminho do `jailbreak`/`kore-agent-pack`):
`location.origin`, `Kore.apiBase`, origens de resource timing, URLs do
`window.electron.storageSnapshot` e o default `127.0.0.1:4096`, filtradas por
`GET /api/info` (tem que devolver `version` + `paths.tmp`).

Caminho do dado (override via `localStorage["kore-progress:path"]`):

```
C:\Users\PC\AppData\Local\Kore\plugins\kore-progress\data\progress.json
```

## Contrato do JSON

```json
{
  "percent": 42,
  "task": "DarkClone 1.3.0",
  "label": "compilando o exe",
  "updated": "2027-01-01T00:18:38.000Z",
  "steps": [
    { "name": "recon", "percent": 10 },
    { "name": "build", "percent": 42 }
  ]
}
```

- `percent` (obrigatorio): 0 a 100, arredondado e cortado pelo plugin.
- `updated` (obrigatorio): ISO UTC. Com mais de 45 s o painel marca
  `desatualizado` em ambar.
- `task`, `label` (opcionais): titulo da tarefa e linha de estado atual.
- `steps` (opcional): ultimas 10 etapas, exibidas como lista.
- `updated` a 100 % dispara um toast uma unica vez por conclusao.

Escrita recomendada (PowerShell, UTF-8 sem BOM, escrita atomica):

```powershell
$p = "$env:LOCALAPPDATA\Kore\plugins\kore-progress\data\progress.json"
$o = [ordered]@{ percent = 42; task = "DarkClone 1.3.0"; label = "compilando o exe"; updated = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.000Z"); steps = @(@{name="recon";percent=10},@{name="build";percent=42}) }
$tmp = "$p.tmp"
[IO.File]::WriteAllText($tmp, ($o | ConvertTo-Json -Depth 4), (New-Object Text.UTF8Encoding($false)))
Move-Item -Force $tmp $p
```

Escrever em `.tmp` e renomear evita que o plugin leia JSON meio escrito (o
plugin trata parse quebrado como "resposta ilegivel" e tenta de novo no proximo
tick).

## Estados do painel

| Estado | Cor | Significado |
| --- | --- | --- |
| ao vivo | verde | dado lido e `updated` com menos de 45 s |
| desatualizado | ambar | dado lido, mas `updated` velho |
| sem tarefa | cinza | HTTP 200 com `percent` 0 e sem `task` |
| sem sessao | vermelho | servidor local recusou a leitura (401/403/404) |
| erro | vermelho | rede, HTTP ou JSON invalido, com backoff ate 8 s |

O 404 do `/api/fs/read` e tratado como recusa, nao como "arquivo ausente":
o `install.mjs` sempre cria `data/progress.json`, entao 404 aqui significa que
o servidor nao deixou ler (o mesmo caso do 401). O leitor tenta tres
estrategias de credencial antes de desistir — sem credencial (`credentials:
omit`, evita cookie/Basic proprios do browser), com credencial do browser
(`include`) e com `Authorization` montado de `Kore.apiBase` quando ela tem
`user:pass` — e grava o resultado no console do renderer
(`[kore-progress] ...`, visivel em `renderer.log`).

`Atualizar` força um tick imediato; `Esc` ou clique fora fecham o painel;
`prefers-reduced-motion` desliga a animacao da barra.

## Instalar

```powershell
node install.mjs --id kore-progress        # repo com install.mjs
node install.mjs --dest C:\temp\plugins    # teste sem tocar na instalacao viva
```

O `install.mjs` copia os arquivos e registra em `_installed.json`; ele nao
recarrega o renderer. Depois de instalar, o plugin passa a rodar por um de:

1. **Botao "Plugins" da UI** — o renderer reexecuta o bundle de todos os
   plugins habilitados (mesmo caminho do toggle/uninstall da propria UI).
   Nao precisa fechar o Kore.
2. **Toggle off/on na UI de plugins** — mesma recarga, apos o POST do toggle.
3. **Reiniciar o Kore** — sempre funciona; reinicio e escolha do operador.

Sem nenhum desses tres, os arquivos estao no lugar mas o HUD ainda nao aparece.

Sem instalador local, o caminho e o hub: `kore.json` aponta para
`syzzxs/kore-progress`. A rota `POST /api/plugins/install` do daemon devolve
400 para qualquer payload nesta build (1.0.27), entao nao ha instalacao local
sem repo.

Remover: `node install.mjs --remove --id kore-progress`.

## HUD

Um slot so, embaixo do cabecalho da sessao (`.session-header-layout`):

| situacao | no slot |
| --- | --- |
| producao com % | barra + `NN%` + ETA (`analisando...` enquanto nao ha taxa) |
| trabalho sem % (app rodando, arquivo zerado) | barra + `Trabalhando` + `analisando...`, azul `data-live=1` |
| nada produzido | `Nada sendo produzido.` cinza, sem barra |

Fora de uma sessao o slot inteiro esconde — nem mensagem nem barra. Barra e
mensagem nunca coexistem: uma substitui a outra no mesmo lugar. Tarefa sem
escrita ha mais de 10 min volta a ociosidade; 100% recente ainda conta como
producao.

### Botao de atualizar

Um icone de seta circular (`↻`) no canto direito do HUD refaz a analise inteira
num clique: solta os caches de eff (300 ms), de deteccao (300 ms), de posicao e
de backoff, religa o poll caso a cadeia de ticks tenha morrido, le o
`progress.json` na hora e reavalia os detectores de trabalho sem cache. O clique
para o bubbling, entao nao abre o painel; o painel abre no clique no resto do
HUD.

Cada clique escreve no `renderer.log`:

```
[kore-progress] atualizar: gate=true via=nenhum eff=true/5/file
[kore-progress] atualizar: progress status=ok percent=5
[kore-progress] atualizar: rotulo em div .timeline-status (anc: ...) texto="Trabalhando"
```

`via=` e o detector que sustentou o estado (`titlebar-busy`, `session-working`,
`timeline-label`, `timeline-lane`, `kore-step`, `kore-thinking`, `stop-button`)
ou `nenhum`; a linha do rotulo diz em que elemento o app escreveu
`Trabalhando`/`Working`, mesmo que nenhum seletor de atributo tenha casado. O
mesmo `via=` aparece na linha periodica `hud session=... working=...`.

## Verificar

```powershell
node --check index.js
node harness.mjs index.js       # 50 checagens de logica pura, do fluxo de leitura e do atualizar
# apos instalar:
Invoke-WebRequest "http://127.0.0.1:41990/api/plugins/bundle" -Headers @{ "X-Kore-Token" = (Get-Content "$env:LOCALAPPDATA\Kore\run\daemon.token" -Raw).Trim() }
```

O bundle servido deve conter `kore-progress` e o CSS deve aparecar em
`css`. Com o plugin ativo, `Select-String renderer.log -Pattern kore-progress`
mostra os ticks (`fs/read ... status=200` quando a leitura passa,
`hud session=true working=... via=...` a cada 2 s e `atualizar: ...` a cada
clique no botao de atualizar). Zero linhas com esse prefixo significa que o
renderer ainda esta rodando uma build anterior — recarregue pelos tres
caminhos da secao Instalar.
