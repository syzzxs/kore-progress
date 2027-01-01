# Kore Progress

Porcentagem de progresso do trabalho em tempo real dentro do Kore: um unico slot
no canto superior esquerdo, embaixo do cabecalho da sessao, que alterna entre a
barra de % (com ETA), o estado `Pensando... ~Xs` enquanto o agente raciocina e a
mensagem de ociosidade. A contagem segue o turno pedido pelo usuario: comeca no
pedido, sobe enquanto o agente produz, vira 100% `Concluído` quando o turno
termina de fato e zera quando chega um pedido novo. A barra e monotona dentro
do turno (nunca regride) e o ETA tem histerese para nao subir e descer sozinho.
Nao ha painel/menu: o HUD so mostra o estado e o botao `↻` refaz a leitura.

## Como funciona

O estado vem de tres fontes, nesta prioridade:

1. **Sessao exibida na tela, pela API do servidor local.** O id da conversa
   aberta sai do mesmo seletor da `lara-motor` (aba ativa da titlebar ou linha
   ativa da navegacao: `/server/<sidecar>/session/<id>`; `draft` vira
   rascunho). Com o id em maos o plugin consulta:
   - `GET /api/session/active` — sessoes cujo agente esta rodando agora. So
     conta se o id da tela estiver nessa lista com `type: "running"`.
   - `GET /api/session/<id>` — titulo, tempos da conversa (`time.busy` = inicio
     do turno corrente, `time.idle` = fim do turno) e `outcome` (`succeeded`,
     `failed` ou vazio; turno encerrado com falha nao vira `Concluído`).
   - `GET /api/session/<id>/message?type=assistant&order=desc&limit=10` — a
     ultima mensagem do assistente, a tool em andamento (`status: "running"` e
     ausencia de `completed`), o primeiro token (`time.firstToken`: ausente no
     turno corrente = `Pensando...`) e o tempo medio de pensamento.
   - `GET /api/session/<id>/message?type=user&order=desc&limit=20` e as
     mensagens do assistente (`limit=60`) — historico dos turnos ja concluidos
     desta sessao (duracao e passos por turno, mediana), usado para estimar % e
     ETA do turno corrente. Cache de 60 s, refeito quando o turno muda.

   Duas sessoes podem estar rodando ao mesmo tempo; vale so a que esta na tela.
2. **`data/progress.json` gravado pelo agente** — e a fonte da porcentagem
   (0–100), da etapa e do carimbo de atualizacao. O plugin faz poll desse
   arquivo pela API de filesystem do servidor local:
   `GET http://127.0.0.1:<porta>/api/fs/read/<path URL-encoded>`. Se o JSON
   trouxer `sessionId`, so vale para aquela sessao; sem `sessionId` vale como
   arquivo recente (janela de 10 min, inclusive 100%, que segue o mesmo prazo
   do `DEAD_MS`). Dentro de um turno rodando, o arquivo so conta se `updated`
   for igual ou posterior a `time.busy` (ou mais novo que o arquivo que existia
   quando o turno comecou); valor herdado do turno anterior nunca vira % do
   turno novo.
3. **Fallback DOM** — so entra quando a API ainda nao identificou a sessao
   (ex.: falha de rede na primeira leitura). Nunca sobrescreve o estado real da
   sessao quando a API respondeu.

A base do servidor e descoberta no runtime (mesmo caminho do
`jailbreak`/`kore-agent-pack`): `location.origin`, `Kore.apiBase`, origens de
resource timing, URLs do `window.electron.storageSnapshot` e o default
`127.0.0.1:4096`, filtradas por `GET /api/info` (tem que devolver `version` +
`paths.tmp`). Igual a `lara-motor`, as chamadas usam o `fetch` do sandbox sem
`credentials: omit`; em 401/403 com `Kore.apiBase` contendo `user:pass`, o
plugin repete com `Authorization: Basic`.

Poll: 2 s; cache da sessao de 500 ms e da ultima mensagem de 3 s.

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
  "sessionId": "ses_d2fbddfb7ffeWdCeeb1uzZS3bv",
  "steps": [
    { "name": "recon", "percent": 10 },
    { "name": "build", "percent": 42 }
  ]
}
```

- `percent` (obrigatorio): 0 a 100, arredondado e cortado pelo plugin.
- `updated` (obrigatorio): ISO UTC; mais de 10 min sem atualizacao volta a
  ociosidade (`DEAD_MS`).
- `sessionId` (opcional, recomendado): id da sessao dona do progresso. Quando
  presente, o plugin ignora o arquivo em qualquer outra sessao; sem ele, vale
  como arquivo recente em qualquer sessao da tela (o id da sessao aberta
  aparece em `tela=` no log do botao de atualizar).
- `task`, `label` (opcionais): titulo da tarefa e linha de estado atual.
- `steps` (opcional): aceito no JSON (lista de etapas), sem exibicao propria no
  HUD.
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

## Leitura e estados

O 404 do `/api/fs/read` e separado pelo corpo: com `_tag: "FileNotFoundError"`
significa que o arquivo ainda nao existe; qualquer outro 404 e recusa da
rota/auth. `401` e `403` tambem viram erro de autorizacao. O resultado de cada
leitura e gravado no console do renderer (`[kore-progress] ...`, visivel em
`renderer.log`), com backoff ate 8 s em erro de rede/HTTP/JSON.

`Atualizar` (`↻`) forca um tick imediato; `prefers-reduced-motion` desliga a
animacao da barra.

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
| agente raciocinando, sem token no turno | `Pensando...` + `~Xs` (media de pensamento da sessao), sem barra, `data-thinking=1`, `data-src=think` |
| producao com % | barra + `NN%` + ETA (`~Xs` pela taxa do turno ou pelo historico congelado no inicio do turno; `analisando...` so sem taxa e sem historico; nunca `finalizando...`) |
| sessao rodando sem % (sem arquivo/checklist/historico) | barra + `Trabalhando` + `analisando...`, azul `data-live=1`, `data-src=session` |
| turno encerrado com sucesso (ate 10 min) | barra em 100% + `Concluído`, `data-src=done` |
| nada produzido | `Nada sendo produzido.` cinza, sem barra |

Como o estado e decidido (`refreshEff`, cache de 300 ms):

1. Turno corrente na sessao da tela (`active[sessionId] === "running"`):
   - **Pensando** — sem mensagem do turno ainda, ou mensagem do turno sem
     `firstToken` e sem tool rodando, ou rotulo DOM `Pensando`/`.kore-thinking`.
     Tem prioridade sobre a barra.
   - **% do arquivo** — `data/progress.json` compativel e gravado depois de
     `time.busy` (ou mais novo que o arquivo visto na criacao do turno); `100`
     no arquivo com o turno ainda rodando segura em `99`, sempre com ETA
     (`~Xs`), nunca `finalizando...`.
   - **Checklist do app** — a primeira leitura do checklist no turno vira a
     BASE (o widget pode mostrar a lista do turno anterior); so a mudanca
     depois da base conta como progresso, nunca o valor herdado.
   - **Estimativa** — media entre a componente de tempo e a de passos, com
     teto 95%: o tempo rende de forma decrescente e para na mediana
     (`95 * e / (e + mediana)`, `e = min(decorrido, mediana)` → teto ~48%);
     os passos do turno entram sobre a mediana de passos. Sem historico,
     `Trabalhando` sem numero (`data-src=session`). Entre checklist alterado e
     estimativa vale o maior; no fim o piso do turno (`floorPct`) garante que a
     % nunca regride, qualquer que seja a troca de fonte.
2. Turno encerrado (`time.idle >= time.busy`, dentro de 10 min):
   `outcome` bom → 100% `Concluído` (`data-src=done`); `outcome` de falha
   (`failed`) nunca vira `Concluído` (cai no arquivo do turno, se houver, ou
   volta a ociosidade).
3. Sessao parada sem turno recente, mas `progress.json` compativel e recente
   (`updated` ha menos de 10 min): trabalhando (`data-src=file`).
4. API nunca respondeu para essa sessao: fallback DOM (`session-working`,
   rotulo `Trabalhando`, botao de parada, checklist) — `data-src=dom`.
5. Nenhum dos acima: `Nada sendo produzido.`.

### Barra monotona e ETA estavel (1.3.2)

- **Barra nunca regride dentro do turno.** `refreshEff` aplica o piso
  `turn.floorPct` (maior % ja atingida): se o arquivo cair, a checklist mudar
  para menor ou a estimativa recuar, o pct exibido fica no piso (e a fonte
  "session" segura o valor em vez de zerar). O contador visual sobe de 1 em 1
  a cada 55 ms e nunca desce; o piso/contador so zeram quando `time.busy` muda
  (pedido novo) ou a sessao da tela troca. O modo `Pensando` nao mexe no
  contador; ao voltar para a barra ela continua de onde parou.
- **ETA sem sobe-e-desce.** A taxa do turno (`rateMs`, ms por ponto) e uma
  EWMA atualizada so quando a % sobe; o ETA e `(100 - pct) * rateMs` e fica
  constante enquanto a % nao anda. Sem taxa ainda, usa
  `histMs` = `avgTurnMs` congelado no inicio do turno (nao muda quando
  `readHistory` recalcula a mediana). O visor atualiza no maximo 1x/s: descer
  e livre (progresso real), subir e limitado ao tempo real decorrido
  (`etaShown + dt`), entao nao ha salto pra cima. As amostras so registram
  avanco (pct maior), nunca sao zeradas por oscilacao.

### Sessao aberta no meio do turno (1.3.3)

- **A % estimada nao satura pelo tempo decorrido.** Abrir uma sessao que ja
  estava rodando ha mais que a mediana nao vira 95%: a componente tempo para
  na mediana (teto ~48%) e so a producao observada (passos do turno sobre a
  mediana de passos, arquivo ou checklist) leva acima; a media tempo + passos
  para em ~71%, nunca 95. Estimativa pura por tempo nunca acende o piso em 95.
- **ETA nunca vira `~1s` de restante zerado.** O historico congelado so rende
  enquanto `median - decorrido > 0`; depois que o turno passa da mediana, sem
  taxa do turno o visor fica em `analisando...` ate um avanco real gerar taxa.
- **Taxa so de ritmo real.** `rateFromSamples` usa a ultima amostra e a mais
  recente com pelo menos 1 s de distancia; amostra colada (dt < 1 s) ou salto
  maior que 10 pontos (troca/salto de fonte) nao conta como ritmo.
- **Regexes multilíngues do fallback DOM** (`Interromper`/`Arrêter`/`Остановить`,
  `Trabalhando`/`Работает`, `Pensando`/`Réfléchit`/`Думает`/`考え中`, `Waiting`/
  `Ожидан`/`待機`) gravadas em UTF-8 correto, sem mojibake.

Um pedido novo muda `time.busy`: o plugin zera amostras, contador visual,
piso, taxa, mensagem lida e passos do turno, recalcula as medias e recomeca do
0. `Concluído` aparece na hora, sem esperar o contador. O turno novo sempre
comeca do 0: o arquivo e o checklist do turno anterior ficam como base e nao
entram como progresso.

Falha transitoria de API depois de a sessao ja ter sido lida mantem o ultimo
estado conhecido (`stale=true` no diagnostico), nunca vira ocioso por engano.
Um 404 da propria sessao (`/api/session/<id>`) significa que ela sumiu do
servidor e encerra o estado rodando.

Fora de uma sessao o slot inteiro esconde — nem mensagem nem barra. Barra e
mensagem nunca coexistem: uma substitui a outra no mesmo lugar. Tarefa sem
escrita ha mais de 10 min volta a ociosidade; `Concluído` (100%) fica ate 10
min depois de `time.idle`, e um turno encerrado com `outcome: "failed"` nunca
vira `Concluído`.

### Botao de atualizar

Um botao fixo de seta circular (`↻`), primeiro item do flex do HUD (20x20,
borda e fundo proprios, opacidade 1, visivel nos dois modos — barra e
mensagem), refaz a analise inteira num clique: solta os caches de eff (300 ms),
de deteccao DOM (300 ms), de sessao (500 ms), de mensagem (3 s), de posicao e
de backoff, religa o poll caso a cadeia de ticks tenha morrido, le a sessao da
tela e o `progress.json` na hora e reavalia tudo sem cache. O clique para a
propagacao; o HUD nao abre painel algum. O
glifo e CSS (`::before`) para o `textContent` do slot seguir exato
(`Nada sendo produzido.`), e `paintHud` garante o botao anexado depois de toda
troca de texto/html.

Cada clique escreve no `renderer.log`:

```
[kore-progress] atualizar: gate=true tela=ses_... rodando=true stale=false titulo="..." eff=true/false/32/session turno=1 passos outcome=-
[kore-progress] atualizar: ativas=[ses_...,ses_...] erro=nenhum msg=msg_... completed=false tool=shell status=running
[kore-progress] atualizar: progress status=ok percent=32 sessionId=ses_...
[kore-progress] atualizar: rotulo em div .timeline-status (anc: ...) texto="Trabalhando"
```

`tela=` e o id da sessao lida do seletor da tela (ou `nenhuma`); `rodando=` e
o resultado de `/api/session/active` filtrado por esse id; `msg=`, `completed=`,
`tool=` e `status=` vem da ultima mensagem do assistente;
`eff=working/thinking/pct/src` e o estado final do HUD; `turno=` e o numero de
passos do turno corrente; `outcome=` e o desfecho do turno na sessao. A linha
do rotulo (`rotulo em ...`) mostra em que elemento o app escreveu
`Trabalhando`/`Working`, mesmo que nenhum seletor de atributo tenha casado. O
mesmo resumo da sessao aparece na linha periodica:

```
[kore-progress] hud tela=ses_... session=true rodando=true working=true thinking=false pct=32 src=session turno=1 busy=1798... idle=0 via=nenhum
```

`via=` e o detector DOM que sustentou o estado (`titlebar-busy`,
`session-working`, `timeline-label`, `timeline-lane`, `kore-step`,
`kore-thinking`, `stop-button`) ou `nenhum` quando a API ja decidiu sozinha;
no estado `Pensando`, `via=` mostra o hint DOM (`timeline-thinking`,
`working-thinking`, `kore-thinking`) ou `api` quando a deducao veio dos tempos
da mensagem.

## Verificar

```powershell
node --check index.js
node harness.mjs index.js       # 155 checagens: logica pura, sessao/contexto real, nao confundir sessoes, ciclo por turno (historico, reset, Concluido, falha), Pensando, 99 com ETA (sem finalizando), arquivo herdado e checklist herdado, checklist so quando muda, HUD, botao e atualizar, sem painel, barra monotona e ETA estavel, sessao aberta no meio de turno longo (sem 95 falso nem ETA ~1s), taxa so de ritmo real
# apos instalar:
Invoke-WebRequest "http://127.0.0.1:41990/api/plugins/bundle" -Headers @{ "X-Kore-Token" = (Get-Content "$env:LOCALAPPDATA\Kore\run\daemon.token" -Raw).Trim() }
```

O bundle servido deve conter `kore-progress` e o CSS deve aparecar em
`css`. Com o plugin ativo, `Select-String renderer.log -Pattern kore-progress`
mostra os ticks (`fs/read ok pct=...`, `hud tela=... session=true rodando=...
working=... pct=... src=... via=...` a cada 2 s e `atualizar: ...` a cada
clique no botao de atualizar). Zero linhas com esse prefixo significa que o
renderer ainda esta rodando uma build anterior — recarregue pelos tres
caminhos da secao Instalar.
