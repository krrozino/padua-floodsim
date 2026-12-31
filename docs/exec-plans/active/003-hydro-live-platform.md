# Hydro Live · ponto de retomada de 30/12/2026

Pausa solicitada pelo mantenedor. A revisão local pode começar. A homologação e a operação ficam pendentes. O FloodSim é experimental. Decisões de emergência cabem às autoridades competentes.

## Onde retomar

A branch local `feat/hydro-live-platform` parte de `2495495b265170d30baaacbea61cd1afb0e7fdc4` (integração da #78). O checkout estava em `feat/history-experience-v2` no commit `4aa9ccefadbf8b13f7464a99173ca9cb26f71591` antes da reconciliação. Os seis worktrees existentes foram preservados. A pesquisa da #77 continua separada. Não houve push, PR nova, migração remota, agendamento, deploy ou mudança de versão.

Último commit de código desta etapa em `b6d562bed91a97e22dbdcaa4df4b3fd07fa237f9`, árvore `409966e936fbda4aa43a1a7346662e4c5cbebb73`. Os testes abaixo têm escopos e momentos diferentes. Repetir no fechamento da candidata.

| Alteração | Evidência disponível | Próximo passo |
| --- | --- | --- |
| `fbb62cb` · permissões, estações, UTC, variações e tendência retrospectiva | Testes com entradas controladas | Confrontar amostra autorizada com a fonte |
| `9fb8981` · coleta compartilhada, revisões, tentativas e agregados horários | PostgreSQL local com TLS e fonte sintética | Provar retenção inclusive em falhas prolongadas, permissões e restauração |
| `1e91fc0` · leitores de observações e séries | Consulta por estação e janela limitada, sem coleta por visita | Revalidar proteção da prévia e limites entre instâncias |
| `8ed4fec` · seleção histórica e planejamento de lacunas | Manifesto e seleção local reproduzíveis | Revisar lacunas antes de pedir qualquer nova aquisição |
| `acf99f2` · histórico e isolamento de acervos | Importação privada e testes de séries | Revisar relógios e conflitos. Repetir navegador |
| `392cc24` · Rio Agora, estados de qualidade, TEST e demonstração | Build principal e pacote acadêmico verificados durante a etapa | Executar novamente as suítes web e conferir capturas |
| `b6d562b` · empacotamento separado para o piloto | Dois testes focados e verificação das fontes | Regenerar em pasta vazia, compilar e verificar a saída real |

## Escopo por fonte

- **ANA — Agência Nacional de Águas e Saneamento Básico / HidroWeb.** Santo Antônio de Pádua, RHN 58790002. A síntese da resposta de 17/12 fornecida pelo mantenedor fundamenta o intervalo de 15 min, a guarda normalizada de 24 h, a pesquisa e a retenção dos resumos derivados sem prazo máximo. O teto interno de 96 tentativas de dados por dia UTC inclui repetições. Preservar atribuição, código e nome. Qualquer ampliação da guarda bruta ou redistribuição exige base própria. A possível exibição pública futura segue desabilitada.
- **Relógios e análise.** Na série adotada, medição e atualização de origem em UTC ficam separadas da consulta. Não extrapolar o contrato a outros endpoints ou datas de publicação. As variações de 15 min, 1, 3, 6, 12 e 24 h dependem de observações válidas. A tendência descreve o passado. Séries derivadas horárias ou diárias mostram sua resolução efetiva. Chuva e vazão ao vivo dependem de semântica e cobertura confirmadas.
- **INEA.** O comunicado de conclusão de 21/12 não contém o teor da resposta complementar. Obter o anexo da Ouvidoria e validar método de acesso, estação, frequência, fuso, guarda, pesquisa, atribuição, exibição e exportação separadamente para telemetria e acervo. O leitor e o adaptador mantêm o feed bloqueado. Os dois acervos reimportados ficam privados, fora do Git. Investigar os horários sem resolução em Ponte Paraoquena e os horários ambíguos, divergências de ano e duplicatas conflitantes em Pádua.
- **SGB.** Os cenários permanecem referências oficiais independentes. Não há conversão validada entre réguas, acionamento automático de manchas, previsão operacional ou alerta oficial.

## Evidência e limites

- A suíte unitária passou de 171 para 202 testes aprovados na última rodada completa executada. Os dois testes do empacotador rodaram separadamente. Typecheck e build principal passaram antes dos ajustes finais.
- PostgreSQL local com TLS e dados sintéticos passou em oito casos, incluindo concorrência, repetição, revisão e interrupção. De 98 tentativas concorrentes na prova de orçamento, 96 foram admitidas. Não houve conexão operacional ao Neon.
- Python passou de 17 para 25 testes aprovados. A mensagem de divergência de manifesto em `test_12_and_13` é a adulteração intencional de um arquivo temporário. A verificação independente do acervo histórico confirmou 98 de 98 artefatos.
- No intervalo de 01/01/2020 03h UTC até 25/11/2026 03h UTC, exclusivo, a seleção local de nível aproveitou 214.082 de 241.920 posições (88,49%). Houve 8.458 ausentes, 14.192 suspeitas de nível constante e 5.188 sem linha. O planejamento usou o material existente, sem download.
- Playwright geral teve 48 aprovações, quatro casos pulados e uma falha na expectativa de indisponibilidade do INEA. A asserção foi ajustada. A confirmação continua pendente, assim como as capturas finais e as configurações isoladas.
- TEST acadêmico sintético compilado e verificado com 38 entradas. A candidata do piloto passou pela verificação de fontes com 80 entradas, 13 eventos públicos e 11 níveis SGB. O verificador de saída foi exercitado com uma estrutura sintética. A saída real do piloto ainda precisa ser compilada e inspecionada.
- Nenhum serviço contratado ou coleta oficial iniciada. O saldo real das franquias de hospedagem, banco, transferências e agendamentos não foi aferido. Um ciclo de 15 min em 31 dias representa 2.976 horários possíveis, sem incluir outras rotinas.

## Ordem de retomada

1. Rever capacidade dos volumes de sistema, checkout e temporários. Usar Node 24, cache e temporários em volume com espaço suficiente. Preservar as evidências privadas.
2. Em ambiente sem credenciais e sem coleta habilitada, verificar a revisão, executar os testes e revisar as telas do monitor e do histórico em desktop e celular.

```powershell
git status --short --branch
git diff --check 2495495b265170d30baaacbea61cd1afb0e7fdc4 HEAD
npm ci --prefer-offline --no-audit --no-fund
npm run typecheck
npm run test:unit
python -m unittest discover -s tests/research -v
npm run build
npm run test:e2e -- --workers=1
npx --no-install playwright test --config playwright.demo-composition.config.ts
npx --no-install playwright test --config playwright.private-pilot.config.ts
```

3. Repetir o caso condicionado a `FLOODSIM_ANA_MODE=demo` em processo isolado. Recriar o pacote acadêmico, executar `scripts/verify-academic-test.mjs` e usar `playwright.academic-test.config.ts` com `FLOODSIM_ACADEMIC_RECEIPT` do pacote correspondente.
4. Gerar outra candidata externa com `node scripts/build-hydro-host.mjs <pasta-nova>`. Verificar com `--verify-source`, instalar e compilar dentro da candidata sem credenciais. Na raiz do repositório, repetir o comando com `--verify-build`. Conferir ausência dos dados privados, arquivos locais e mapas de código indevidos.
5. Atualizar os guias técnicos, registrar a homologação no diário e revisar o diff completo antes de qualquer decisão sobre envio. Integrar pesquisa ou alterar a versão exige decisão específica.

## Pré-condições de operação e reversão

**Somente revisão local e ensaio sintético local liberados nesta pausa.** A homologação hospedada do TEST, os pilotos ANA e INEA, a guarda operacional prolongada e a publicação permanecem bloqueados.

Para ANA, aprovar explicitamente o alvo isolado, comprovar proteção de acesso, disponibilidade e custo. A configuração de servidor inclui `FLOODSIM_ANA_MODE`, `FLOODSIM_ANA_PILOT_APPROVED`, `FLOODSIM_PROTECTED_PREVIEW`, `FLOODSIM_ANA_SHARED_POSTGRES_URL`, `FLOODSIM_ANA_IDENTIFIER`, `FLOODSIM_ANA_PASSWORD`, `FLOODSIM_ANA_SESSION_SECRET`, `FLOODSIM_ANA_DAILY_QUERY_CAP`, `FLOODSIM_ANA_CACHE_NAMESPACE` e `FLOODSIM_ENABLE_ANA_UPDATER`. Manter segredos no cofre do destino autorizado. Não incluir segredos no cliente, no TEST ou no controle de versão. A configuração declarada não substitui a prova de proteção contra acesso anônimo.

Antes de migrar, ensaiar restauração em banco descartável. A CLI `node scripts/maintain-ana-postgres.ts` recebe uma ação por vez, `--migrate` para esquema v2 ou `--retain` para retenção. Exige modo compatível, conexão TLS e confirmação por `FLOODSIM_ANA_MAINTENANCE_TARGET` e `FLOODSIM_ANA_MAINTENANCE_ACTION`. Executar em processo separado do coletor, sem acesso à fonte. A migração preserva a base anterior e acrescenta revisões, agregados e tentativas. Validar limpeza periódica independente do sucesso da coleta e política de backups antes de operar.

Para interromper um futuro piloto, suspender agenda e atualizador, bloquear acesso observado e conferir ausência de novas tentativas. Repor a versão anterior compatível, preservar o banco e os registros de auditoria e verificar o isolamento do TEST. Não executar reversão destrutiva automática. Nesta etapa não há serviço remoto novo a reverter.

## Revisão local de 31/12/2026

Este roteiro complementa o checkpoint de 30/12. Os resultados por revisão ficam no Diário de Pesquisa.

- O coletor exige esquema v2 e vínculo compatível entre o banco e o modo de execução antes de reservar orçamento ou consultar a fonte. Se houver linhas legadas sem representação v2, interromper a migração e resolver a classificação e a retenção em cópia controlada.
- Os resumos e a expiração precisam concluir juntos. Em falha, o rollback preserva as linhas para nova tentativa. A leitura corta o período vencido, mas a indisponibilidade da base ou da manutenção pode atrasar a exclusão física. Antes de operar, aprovar a política para backups, testar restauração, manter a retenção independente da coleta e sinalizar atraso de manutenção.
- A variação exige as duas medições válidas no intervalo exato. A retenção pode deixar a referência de 24 h indisponível. As séries de demonstração mais extensas têm validação própria. O acervo local continua condicionado ao direito da estação e da variável.
- Para reproduzir os quatro casos condicionais do Playwright, executar separadamente o modo `FLOODSIM_ANA_MODE=demo`, a configuração `playwright.demo-composition.config.ts` e a configuração `playwright.private-pilot.config.ts` com o leitor sintético ativo e depois com `FLOODSIM_PRIVATE_PILOT_OFF=1`. Usar processos separados sem credenciais.
- Após verificar a compilação externa com `--verify-build`, apontar `FLOODSIM_TEST_HOST_BUILD` para a pasta compilada e executar `npx --no-install playwright test --config playwright.hydro-host.config.ts` em dois processos com `FLOODSIM_TEST_HOST_DEMO` igual a `1` e `0`. O segundo simula uma prévia sem aprovação. Ambos usam apenas o servidor local e o mapa sintético.
- A auditoria do Turbopack admite uma única referência simbólica de nome versionado para o diretório canônico do próprio pacote `pg`. Inspeciona o destino e rejeita redirecionamentos externos, rotas imprevistas e mapas de código públicos. A proteção da hospedagem exige prova separada em ambiente autorizado.
