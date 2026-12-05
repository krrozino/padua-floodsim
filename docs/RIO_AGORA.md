# Rio Agora · ANA 58790002

O painel consulta um snapshot com a série telemétrica adotada da estação Santo Antônio de Pádua II. O endpoint existente recebe `provider=ana&station=58790002`, aceita apenas parâmetros conhecidos e responde sem cache HTTP. O leitor abre somente o snapshot configurado. Nenhum request do navegador inicializa o atualizador ou acessa a ANA.

O [manual ANA de 20/02/2026](https://www.gov.br/ana/pt-br/assuntos/monitoramento-e-eventos-criticos/monitoramento-hidrologico/orientacoes-manuais/manuais/manual-hidrowebservice_publica.pdf) e o [OpenAPI v1](https://www.ana.gov.br/hidrowebservice/swagger-ui/index.html) documentam autenticação GET com os cabeçalhos `Identificador` e `Senha` em `/EstacoesTelemetricas/OAUth/v1`. O atualizador reutiliza o token Bearer em memória por até 55 minutos. A consulta `HidroinfoanaSerieTelemetricaAdotada/v1` usa `DATA_LEITURA` e `HORA_24`, sem redirecionar, com prazo total de 10 s e limite de 256 KiB. O [ensaio da coordenação](https://github.com/krrozino/padua-floodsim/issues/6#issuecomment-7428947218) comprovou autenticação e série em uma janela de sete dias. A candidata testa a janela de 24 h com fornecedor sintético.

A cota original é em centímetros. O painel divide por 100 e apresenta metros. A série retém zero com controle de qualidade (QC) 0 e distingue valores ausentes, suspeitos (1), ruins (2) e conflitos de revisão como sem cota válida. O instante de medição identifica o registro. A revisão com atualização mais recente prevalece e a consulta local é armazenada separadamente. Os snapshots têm horários em UTC. A tela converte para `America/Sao_Paulo`. O manual mostra timestamps sem offset e não informa o fuso de origem da série adotada. A fixture assume `-03:00`. Em modo observado, o responsável precisa confirmar e fornecer o offset da fonte antes de ativar o atualizador. Medições e revisões posteriores ao instante da consulta invalidam o lote e preservam o snapshot anterior. O leitor também recusa snapshots persistidos com esses carimbos. A comparação é feita em UTC, sem tolerância. A revisão pode estar ausente e não se impõe uma ordem entre medição e revisão.

O navegador lê a cada 5 min. O snapshot fica desatualizado após 45 min sem uma nova medição válida ou 10 min sem uma consulta concluída. Sem cota válida nas últimas 24 h, o estado é indisponível. Ausência, snapshot vencido, erro de leitura ou classificação incompatível não acionam a origem. O atualizador limita tentativas à cadência de 5 min em um processo, usa uma trava exclusiva no caminho do snapshot e substitui o arquivo atomicamente após validar a resposta. Uma falha preserva o último snapshot válido. O modo é explícito e desligado na configuração padrão. A trava local não coordena réplicas com sistemas de arquivos distintos.

## Demonstração em PowerShell

Use dois terminais na worktree, com Node 24 e a configuração de armazenamento do projeto em ambos. O mesmo caminho deve ser informado aos dois processos. Use diretórios novos para cada cenário.

```powershell
& 'D:/programations/_operacoes/armazenamento/Usar-Programations.ps1' -Project floodsim
$env:FLOODSIM_ENABLE_LIVE_INEA = 'false'
$env:FLOODSIM_ANA_MODE = 'synthetic'
$env:FLOODSIM_ANA_SYNTHETIC_SNAPSHOT = Join-Path $env:TEMP 'rio-agora-demo/atual.json'
New-Item -ItemType Directory -Force (Split-Path -Parent $env:FLOODSIM_ANA_SYNTHETIC_SNAPSHOT) | Out-Null
```

No primeiro terminal execute `node scripts/run-ana-snapshot.ts --synthetic`. Sem abrir a aplicação, o atualizador começa a gravar a série sintética. Use `--once` para um único ciclo e combine com `--stale`, `--empty` ou `--failure` em caminhos separados para provar os demais estados. No segundo terminal execute `npm run build` e `npm run start -- --hostname 127.0.0.1`. Abra o painel Monitoramento ou consulte `http://127.0.0.1:3000/api/hydro/observations?provider=ana&station=58790002`. O rótulo de demonstração e a classificação sintética vêm do snapshot validado. Encerre os processos com Ctrl+C.

## Condições para o TEST

Antes de qualquer ativação, registrar em [Dados e fontes](DATA_SOURCES.md) os direitos de consumo automatizado, retenção e exibição e a cadência permitida. Confirmar o fuso de origem e a identidade da estação. Validar TLS e egresso no destino e a proteção do TEST, incluindo acesso ao snapshot, escopo das credenciais e registros sem valores privados. Escolher e autorizar um único atualizador com armazenamento durável acessível aos leitores e limites incluídos no destino. A trava e o arquivo usados nesta prova local não substituem essa decisão. Se o atualizador cair enquanto mantém a trava, o operador deve confirmar que ele parou antes de remover manualmente o arquivo de trava.

No modo observado, o leitor só precisa de `FLOODSIM_ANA_MODE=observed` e `FLOODSIM_ANA_OBSERVED_SNAPSHOT` absoluto. Somente o processo atualizador recebe credenciais por mecanismo aprovado, além de `FLOODSIM_ENABLE_ANA_UPDATER=true` e `FLOODSIM_ANA_SOURCE_OFFSET` verificado. Manter caminhos e configurações de demonstração distintos. A candidata preserva o histórico documentado e o adaptador INEA desligado no ambiente de prova. O painel ANA não altera cotas SGB nem gera previsão.