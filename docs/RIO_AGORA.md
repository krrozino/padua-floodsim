# Rio Agora · ANA 58790002

O painel consulta um snapshot com a série telemétrica adotada da estação Santo Antônio de Pádua II. O endpoint existente recebe `provider=ana&station=58790002`, aceita apenas parâmetros conhecidos e responde sem cache HTTP. Em operação com arquivo, o leitor abre somente o snapshot configurado. Nenhum request do navegador inicializa o atualizador ou acessa a ANA.

O [manual ANA de 20/02/2026](https://www.gov.br/ana/pt-br/assuntos/monitoramento-e-eventos-criticos/monitoramento-hidrologico/orientacoes-manuais/manuais/manual-hidrowebservice_publica.pdf) e o [OpenAPI v1](https://www.ana.gov.br/hidrowebservice/swagger-ui/index.html) documentam autenticação GET com os cabeçalhos `Identificador` e `Senha` em `/EstacoesTelemetricas/OAUth/v1`. O atualizador reutiliza o token Bearer em memória por até 55 minutos. A consulta `HidroinfoanaSerieTelemetricaAdotada/v1` usa `DATA_LEITURA` e `HORA_24`, sem redirecionar, com prazo total de 10 s e limite de 256 KiB. O [ensaio da coordenação](https://github.com/krrozino/padua-floodsim/issues/6#issuecomment-7428947218) comprovou autenticação e série em uma janela de sete dias. A candidata testa a janela de 24 h com fornecedor sintético.

A cota original é em centímetros. O painel divide por 100 e apresenta metros. A série retém zero com controle de qualidade (QC) 0 e distingue valores ausentes, suspeitos (1), ruins (2) e conflitos de revisão como sem cota válida. O instante de medição identifica o registro. A revisão com atualização mais recente prevalece e a consulta local é armazenada separadamente. Os snapshots têm horários em UTC. A tela converte para `America/Sao_Paulo`. O manual mostra timestamps sem offset e não informa o fuso de origem da série adotada. A fixture assume `-03:00`. Em modo observado, o responsável precisa confirmar e fornecer o offset da fonte antes de ativar o atualizador. Medições e revisões posteriores ao instante da consulta invalidam o lote e preservam o snapshot anterior. O leitor também recusa snapshots persistidos com esses carimbos. A comparação é feita em UTC, sem tolerância. A revisão pode estar ausente e não se impõe uma ordem entre medição e revisão.

O navegador lê a cada 5 min. O snapshot fica desatualizado após 45 min sem uma nova medição válida ou 10 min sem uma consulta concluída. Sem cota válida nas últimas 24 h, o estado é indisponível. Ausência, snapshot vencido, erro de leitura ou classificação incompatível não acionam a origem. O atualizador limita tentativas à cadência de 5 min em um processo, usa uma trava exclusiva no caminho do snapshot e substitui o arquivo atomicamente após validar a resposta. Uma falha preserva o último snapshot válido. O modo é explícito e desligado na configuração padrão. A trava local não coordena réplicas com sistemas de arquivos distintos.

## Demonstração sem gravação em disco

O modo servidor `FLOODSIM_ANA_MODE=demo` gera a série em memória a cada leitura, sem ler arquivo de dados, acessar ANA/INEA ou iniciar atualizador. O navegador mostra “Demonstração com dados sintéticos” e distingue os horários de medição simulada e de geração. São 96 posições de 15 minutos nas últimas 24 h, incluindo cota zero e uma medição sem valor. As cotas servem apenas à demonstração da interface. A janela se desloca com o relógio do servidor. Esse modo desabilita a coleta legada INEA mesmo se a variável antiga estiver ligada. Sem configuração de modo, o endpoint ANA responde 503 e não gera exemplos.

No PowerShell, com dependências do projeto instaladas na worktree:

```powershell
& 'D:/programations/_operacoes/armazenamento/Usar-Programations.ps1' -Project floodsim
$env:NEXT_TELEMETRY_DISABLED = '1'
$env:FLOODSIM_ENABLE_LIVE_INEA = 'false'
npm run build
$env:FLOODSIM_ANA_MODE = 'demo'
npm run start -- --hostname 127.0.0.1
```

Abra Monitoramento ou consulte `http://127.0.0.1:3000/api/hydro/observations?provider=ana&station=58790002`. Para a prova com escrita e conexões de saída bloqueadas, substitua o último comando pelo seguinte, com Node 24, e execute `npm run test:e2e -- tests/hydro-monitoring.spec.ts` em outro terminal na mesma worktree e com o modo `demo`.

```powershell
$env:NODE_DISABLE_COMPILE_CACHE = '1'
node --permission '--allow-fs-read=*' --allow-addons --require ./tests/fixtures/hydro/read-only-runtime.cjs ./node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 3000
```

Para desativar, remova `FLOODSIM_ANA_MODE` e reinicie o servidor com a coleta do INEA desligada. Confirme HTTP 503 e ausência de exemplo. A flag só é aceita na configuração do servidor. Parâmetros do visitante não habilitam o modo.

### Pré-voo do TEST protegido

Reutilizar o destino acadêmico protegido somente após confirmar SHA, proteção do acesso, franquia incluída e efeitos de gatilhos. Limitar `FLOODSIM_ANA_MODE=demo` ao destino de teste aprovado, sem credenciais, caminhos de snapshot ou variáveis de coleta real. Validar o 200 sintético com `no-store`, rótulo, estação, zero e lacuna, e preservar o SHA anterior para reversão. Para retirar a demonstração, reverter conforme o destino aprovado e conferir o 503 com o modo inativo. Esta prova local cobre o endpoint hidrológico. O mapa e o navegador podem consultar seus próprios serviços conforme a configuração.

## Prova do atualizador local com arquivo

Use dois terminais na worktree, com Node 24 e a configuração de armazenamento do projeto em ambos. O mesmo caminho deve ser informado aos dois processos. Use diretórios novos para cada cenário.

```powershell
& 'D:/programations/_operacoes/armazenamento/Usar-Programations.ps1' -Project floodsim
$env:FLOODSIM_ENABLE_LIVE_INEA = 'false'
$env:FLOODSIM_ANA_MODE = 'synthetic'
$env:FLOODSIM_ANA_SYNTHETIC_SNAPSHOT = Join-Path $env:TEMP 'rio-agora-demo/atual.json'
New-Item -ItemType Directory -Force (Split-Path -Parent $env:FLOODSIM_ANA_SYNTHETIC_SNAPSHOT) | Out-Null
```

No primeiro terminal execute `node scripts/run-ana-snapshot.ts --synthetic`. Sem abrir a aplicação, o atualizador começa a gravar a série sintética. Use `--once` para um único ciclo e combine com `--stale`, `--empty` ou `--failure` em caminhos separados para provar os demais estados. No segundo terminal execute `npm run build` e `npm run start -- --hostname 127.0.0.1`. Abra o painel Monitoramento ou consulte `http://127.0.0.1:3000/api/hydro/observations?provider=ana&station=58790002`. O rótulo de demonstração e a classificação sintética vêm do snapshot validado. Encerre os processos com Ctrl+C.

### Aceite do piloto privado em Windows

O ensaio usa o mesmo atualizador e o mesmo leitor do procedimento em dois terminais. O Playwright abre um servidor na porta 3176, somente em loopback, com escrita desabilitada e conexões de saída bloqueadas no processo Node. A configuração desliga INEA e remove as variáveis de credenciais ANA dos processos do ensaio. O arquivo fica em um diretório temporário exclusivo fora do Git, em `D:/programations/_tmp/floodsim`. O Chromium usa a instalação existente do Edge quando indicado pelo canal. A permissão de carregar o módulo nativo do Next vale para o ensaio local e não equivale a isolamento de rede do sistema operacional.

```powershell
& 'D:/programations/_operacoes/armazenamento/Usar-Programations.ps1' -Project floodsim
$env:NEXT_TELEMETRY_DISABLED = '1'
$env:PLAYWRIGHT_CHANNEL = 'msedge'
npm run build -- --webpack
npm run test:e2e -- --config playwright.private-pilot.config.ts
$env:FLOODSIM_PRIVATE_PILOT_OFF = '1'
npm run test:e2e -- --config playwright.private-pilot.config.ts
Remove-Item Env:FLOODSIM_PRIVATE_PILOT_OFF
```

O primeiro ensaio verifica expiração, preservação da última cópia após falha do gravador, um único sucesso entre dois gravadores concorrentes e recuperação na interface pela consulta periódica ao servidor. A série cobre 96 posições de 15 min, com offset sintético explícito, zero válido e uma posição sem cota válida. No Histórico, abra **Reproduzir série sintética no Histórico** e selecione o JSON criado pelo piloto. A leitura ocorre localmente no navegador, com cota em centímetros no replay e metros no Rio Agora. O importador sintético da #37 continua aceito. O Histórico recusa o formato de snapshot observado. O segundo ensaio inicia com o modo desligado e confirma HTTP 503 mesmo com um arquivo válido no caminho. Para reverter a execução manual, pare o gravador, remova a variável de modo e reinicie o leitor em loopback com INEA desligado.

Uma resposta vazia, um carimbo de consulta futuro ou uma mudança de offset na mesma série impede a substituição do arquivo. A última cópia conserva seu horário original, fica atrasada ou expira pelas regras do leitor. Mudanças aprovadas de referência temporal exigem outro caminho de snapshot. O arquivo atômico oferece uma janela móvel, e a retenção histórica persistente exige decisão por fonte.

Para reproduzir a regressão de posse, crie um diretório descartável em `D:/programations/_tmp/floodsim` com um `snapshot.json` sintético e defina `FLOODSIM_PRIVATE_PILOT_DIRECTORY` para esse diretório antes de executar os dois cenários. Compare o SHA-256 da fixture antes e após cada execução. O processo principal cria outro diretório exclusivo e só esse caminho é compartilhado com os workers.

## Condições para ativação de coleta real

Antes de qualquer ativação, registrar em [Dados e fontes](DATA_SOURCES.md) os direitos de consumo automatizado, retenção e exibição e a cadência permitida. Confirmar o fuso de origem e a identidade da estação. Validar TLS e egresso no destino e a proteção do TEST, incluindo acesso ao snapshot, escopo das credenciais e registros sem valores privados. Escolher e autorizar um único atualizador com armazenamento durável acessível aos leitores e limites incluídos no destino. A trava e o arquivo usados nesta prova local não substituem essa decisão. Se o atualizador cair enquanto mantém a trava, o operador deve confirmar que ele parou antes de remover manualmente o arquivo de trava.

No modo observado, o leitor só precisa de `FLOODSIM_ANA_MODE=observed` e `FLOODSIM_ANA_OBSERVED_SNAPSHOT` absoluto. Somente o processo atualizador recebe credenciais por mecanismo aprovado, além de `FLOODSIM_ENABLE_ANA_UPDATER=true` e `FLOODSIM_ANA_SOURCE_OFFSET` verificado. Manter caminhos e configurações de demonstração distintos. A candidata preserva o histórico documentado e o adaptador INEA desligado no ambiente de prova. O painel ANA não altera cotas SGB nem gera previsão.

O próximo ensaio privado pode usar o Windows já mantido, com o leitor em loopback e um diretório dedicado em D: fora do Git. Confirme primeiro a autorização de retenção, exposição e cadência da ANA, além do relógio e da régua da estação 58790002. Esse destino permite ensaiar persistência e reversão sem provisionamento. A operação contínua depende de um host com disponibilidade e isolamento confirmados. Para INEA, aguarde contrato da fonte oficial, identificação da estação, relógio, unidade, régua, qualidade e direitos pelo trâmite institucional. Os modos sintéticos mantém o INEA desligado e a candidatura acadêmica tem suas próprias entradas de build.

## Contrato OpenAPI v1 e destino hospedado (R$ 0)

A consulta oficial `HidroinfoanaSerieTelemetricaAdotada/v1` exige os parâmetros exatos do OpenAPI v1 (`Código da Estação`, `Tipo Filtro Data=DATA_LEITURA`, `Data de Busca (yyyy-MM-dd)` e `Range Intervalo de busca=HORA_24`). Sem confirmação formal do fuso de origem da série adotada, o normalizador preserva o relógio da fonte (`sourceOffset: "unconfirmed"`) sem impor `-03:00` e separa o instante de consulta em UTC (`retrievedAt`). Leituras atrasadas permanecem visíveis com estado `Desatualizado`.

Para hospedagem sem custo adicional:
- **Vercel Hobby Cron não atende tempo real**: o plano Hobby executa crons apenas diariamente (com janela de 1 h) e aciona apenas produção; não serve para cadência de 5–15 min.
- **Caminho recorrente gratuito vs sob demanda**:
  1. *Atualizador recorrente em host existente (recomendado quando houver armazenamento durável R$ 0)*: um único processo `scripts/run-ana-snapshot.ts --observed` grava atomicamente o snapshot validado a cada 5–15 min em armazenamento durável acessível ao leitor; o leitor nunca expõe credenciais ANA nem dispara coleta por visitante.
  2. *Leitura sob demanda com cache TTL no servidor (alternativa sem disco durável no Vercel)*: requer cache compartilhado/memória com TTL mínimo de 5–15 min, lock por instância e credenciais no servidor, ficando sujeito a cold starts e sem histórico persistente entre instâncias.
- **O que falta para hospedar**: (1) não há Worker Cloudflare existente para este projeto nem disco durável no Vercel Hobby — escolher e autorizar um armazenamento durável R$ 0 (ou aprovar explicitamente o modo sob demanda com cache TTL sem criar novos recursos pagos); (2) configurar `FLOODSIM_ANA_MODE=observed` e credenciais apenas no ambiente servidor autorizado, após autorização do mantenedor para `main`/deploy.

## Candidata Vercel Schedules (`schedule/v1beta`) + Runtime Cache (Preview privado)

Para o **TEST acadêmico privado** na Vercel existente (`R$ 0`), a candidata adiciona coleta agendada sem serviço externo separado:

- **Coletor privado**: `POST /api/internal/ana-collect` (`app/api/internal/ana-collect/route.ts`), validado por `@vercel/schedules` (`handleSchedule` para CloudEvents `com.vercel.schedule.v1beta`) e restrito por `experimentalTriggers: [{ type: "schedule/v1beta" }]` em `vercel.preview-schedule.json` (`maxDuration: 15`). Recusa execução em `production` por padrão (`VERCEL_ENV=production` bloqueado salvo opt-in explícito).
- **Armazenamento efêmero regional**: `@vercel/functions` (`getCache({ namespace })` em `lib/hydro/anaRuntimeCache.ts`) com TTL de **24 h** (`86400` s — cópia móvel sem promessa de arquivo histórico) e namespace segregado por projeto, ambiente e candidata (`floodsim-ana:<project>:<env>:<candidate>`). Em falha ou resposta inválida, a última cópia válida é preservada; sem cópia válida ou após 24 h, `GET /api/hydro/observations?provider=ana&station=58790002` responde `503` com `Cache-Control: no-store`.
- **Cadência, jitter e defasagem explícita**: o Vercel Schedules no plano Hobby executa no máximo a cada **15 min** com janela de atraso (**jitter**) fixa de **15 min** (limite de 5.000 execuções/mês por equipe; 1 schedule `*/15 * * * *` consome até **2.976 execuções/mês** em 31 dias). Por isso, o leitor em Runtime Cache considera a consulta atrasada (`Desatualizado`) após **35 min** (`ANA_SCHEDULE_STALE_MS`), preservando os **5 min** de polling do navegador (`ANA_POLL_MS`) e os **10 min** do coletor local em arquivo (`scripts/run-ana-snapshot.ts`). O rótulo `Consulta recente` segue preservando a idade desconhecida da medição quando `sourceOffset` é `"unconfirmed"`.
- **Configuração opt-in exclusiva de preview e controle de ramo**: `vercel.json` permanece inalterado (`"git": { "deploymentEnabled": false }`, sem `schedules` nem `experimentalTriggers`). A ativação no preview privado usa `vercel.preview-schedule.json` apenas em deploy manual controlado (para evitar que múltiplos pushes em branches criem agendas paralelas e esgotem a cota mensal da equipe), com as variáveis de preview:
  - `FLOODSIM_ANA_MODE=observed` (ou `synthetic` para ensaio sem ANA real)
  - `FLOODSIM_ANA_RUNTIME_CACHE=true`
  - `FLOODSIM_ENABLE_ANA_UPDATER=true` (apenas em `observed`)
  - `FLOODSIM_ENABLE_LIVE_INEA=false`
  - `FLOODSIM_ANA_IDENTIFIER`, `FLOODSIM_ANA_PASSWORD` e `FLOODSIM_ANA_SESSION_SECRET` (segredo somente servidor >= 16 caracteres para selar a sessão OAuth em AES-256-GCM no Runtime Cache com TTL de 55 min, evitando login a cada execução de 15 min)
- **Caminho agendado observado em PostgreSQL** usa `FLOODSIM_ANA_SHARED_POSTGRES_URL` para coordenar e persistir a coleta. O Runtime Cache continua obrigatório para a sessão selada, inclusive quando apenas o PostgreSQL foi habilitado para os snapshots. O leitor usa a cadência de `FLOODSIM_ANA_SCHEDULE_CADENCE_MS` (15 min por padrão), mais 15 min de atraso de disparo e 5 min de margem. Os limites de 45 min para idade da medição e 24 h para indisponibilidade continuam independentes da cadência.
- **Reversão**: desativar a agenda `ana-58790002-collect` no Preview e confirmar que deixou de executar. Restaurar o endereço do TEST ao deployment sintético anterior e remover as credenciais associadas ao Preview observado. Com o modo observado e o cache desligados, o endpoint ANA responde `503`.

## Evolução local Generation 2 (`MONITORAR` · `Adotada`/`Detalhada`, SQLite e UI)

- **Suporte `Adotada` e `Detalhada` (`lib/hydro/providers/anaAdapter.ts` + `lib/hydro/anaSeries.ts`):** o adaptador aceita `endpointKind: "adotada" | "detalhada"` (`HidroinfoanaSerieTelemetricaAdotada/v1` e `HidroinfoanaSerieTelemetricaDetalhada/v1`) e `searchDate` opcional (`YYYY-MM-DD`, ex.: ensaio reproduzível de `2023-01-08`), com coalescência *single-flight* no `/OAUth/v1`, probe `ensureWritable()` antes de autenticar, reautenticação única em `401`, falha fechada em `403` e *backoff* limitado em `429`/`5xx`. Esquemas não mapeados em `Detalhada` falham de forma fechada (`ANA detailed contract invalid`).
- **Coletor local desacoplado e separação do `collector_archive.sqlite`:** `scripts/run-ana-snapshot.ts` suporta `--run-once`, `--start`, `--status` e `--stop` (protocolo seguro para Windows via arquivo sentinela `collector.stop`). Em modo `--start`, opera em cadência nominal de **15 minutos** (`ANA_LOCAL_CADENCE_MS`) e respeita o teto diário de **96 consultas/dia** (`ANA_MAX_DAILY_QUERIES`), registrando orçamento diário, execuções (`collector_runs`) e séries históricas (`stage_observations`) em `collector_archive.sqlite` (`node:sqlite` `DatabaseSync`) exclusivamente dentro de `FLOODSIM_LOCAL_DATA_DIR`, mantendo `atual.json` (janela operacional atômica de 24 h) e o diretório do snapshot isolados. Quando `snapshot.cadenceMs` está presente (15 min), o limiar de consulta atrasada usa `35 min` (`2 * cadenceMs + 5 min`), evitando falsos `Desatualizado` entre ciclos.
- **Diagnósticos e janelas estendidas:** `GET /api/hydro/diagnostics` expõe estado sanitizado (sem segredos) e contagem diária frente ao teto de `96`; `GET /api/hydro/observations` mantém o `503` padrão quando desligado, suporta `6h`/`12h`/`24h` sobre o snapshot operacional e restringe `7d`/`30d`/`custom` ao `collector_archive.sqlite` autorizado (respondendo `503` `source_unavailable` sem fallback silencioso quando ausente).
- **Rio Agora UI e contrato temporal de 7 estados:** `AnaRiverCard.tsx` preserva o indicador único `role="status"` com os rótulos canônicos (`Consultando…`, `Consulta recente`, `Atualizado`, `Desatualizado`, `Indisponível`), expõe o estado granular de 7 estados (`data-observation-state`) e o estado de fuso não confirmado, exibe a cota em metros com conversão explícita (`cm originais ÷ 100`), indicadores verificáveis em `lib/hydro/windowMetrics.ts` (variações `1h`/`3h`/`6h` sem interpolação dentro de `±7,5 min`, máxima/mínima, taxa exata `Δt` em `cm/h` e chuva somente com `coverageKnown === true`, caso contrário `"cobertura indisponível"`), além do gráfico interativo `RioAgoraChart.tsx` (zoom, tooltip acessível por teclado, faixas de lacuna > 30 min/conflitos sem interpolação, seleção de janela com bloqueio explícito para faixas não autorizadas e linhas de referência `2,40 m` / `2,75 m` / `3,10 m` restritas à `58790002`).
- **Auditoria passiva INEA (`2026-12-07T20:41:08Z`):** inspeção única em DevTools de `https://alertadecheias.inea.rj.gov.br/alertadecheias/21304212020.html` observou `HTTP 200` (`ETag: "1641de-9d73c-662112ca152c0"`, `Last-Modified: Mon, 07 Dec 2026 20:36:03 GMT`, `meta refresh=300`, sem `Cache-Control`), ausência de XHR para `21304212020.xml`, dois iframes `SAMEORIGIN` (`hidro213042120.html` e `graficos213042120.html`, `HTTP 200`), estação `"Santo Antônio de Pádua - rio Pomba"`, gráficos Highcharts (`"Nível(metros)"` e `"Chuva (milimetros)"`), limiares INEA próprios (`"Cota de 80%"` `4,00 m` e `"Cota de transbordamento"` `5,00 m`), carimbos `DD/MM/YYYY HH:mm` sem offset explícito e erros de ativos legados (mixed-content/404). Sem licença de redistribuição aberta, `FLOODSIM_ENABLE_LIVE_INEA=false` e `crosswalkValidated = false` permanecem obrigatórios, sem copiar séries numéricas ao vivo para o Git e sem aplicar limiares do INEA à estação `58790002`.

### Configuração privada do driver PostgreSQL (coletor local)

- **Materialização explícita sem `connectionString` (`lib/hydro/anaPostgresStore.ts` + `scripts/run-ana-snapshot.ts`):** quando `FLOODSIM_ANA_SHARED_POSTGRES_URL` é informado (exclusivo com `FLOODSIM_ANA_SHARED_STORE_PATH`, sem fallback para SQLite), `resolveAnaSharedPostgresConfig` valida protocolo (`postgres://` ou `postgresql://`), host, porta (`1..65535`, padrão `5432`), nome do banco e credenciais, materializando apenas campos explícitos para `new Pool(...)` (`host`, `port`, `database`, `user`, `password`, `connectionTimeoutMillis: 5000`, `max: 4`). O campo `connectionString` não é repassado ao `pg` para impedir que o parser interno do driver sobrescreva a política TLS.
- **TLS estrito e allowlist curta:** `ssl` é fixado em `{ rejectUnauthorized: true, servername: host }` para hostnames (ou `{ rejectUnauthorized: true }` para IPs), exigindo verificação de certificado e hostname. Somente `sslmode` (`require`, `verify-ca`, `verify-full`), `channel_binding` (`require`, `prefer`) e `application_name` (`^[a-zA-Z0-9._-]{1,64}$`) são aceitos na query string, sem chaves duplicadas nem fragmentos. Parâmetros não reconhecidos ou inseguros falham de forma fechada (`AnaSharedStoreUnavailableError`) antes de qualquer egress, sem ecoar valores ou segredos nas mensagens de erro.
