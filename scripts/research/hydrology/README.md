# Pádua FloodSim — Pipeline Científico de Séries Hidrológicas Históricas

Pipeline Python reproduzível, isolado da aplicação web (`app/`, `components/`, `lib/`), para aquisição, normalização, controle de qualidade, extração de eventos candidatos e piloto exploratório (persistência e tendência) das estações do Rio Pomba.

## Ambiente e Dependências

- **Python:** `>= 3.11` (executado originalmente em `Python 3.14.7`; CI validado em `Python 3.12`)
- **Dependências externas:** nenhuma (apenas biblioteca padrão Python — `urllib`, `xml.etree.ElementTree`, `csv`, `json`, `hashlib`, `statistics`, `datetime`, `unittest`) para garantir reprodutibilidade determinística sem conflitos de pacotes.

## Separação em Camadas

1. `acquire.py` — aquisição sequencial via allowlist (`telemetriaws1.ana.gov.br`, `alertadecheias.inea.rj.gov.br`), HTTPS obrigatório, validação de esquema/host antes de cada redirecionamento (máximo de 3 saltos, rejeição de downgrade HTTP), limite efetivo de bytes, timeout, retries limitados, verificação obrigatória de SHA-256 antes de reutilizar arquivos existentes e gravação em `data/raw/hydrology/` (ignorado pelo Git).
2. `parse.py` — parsers determinísticos offline para XML SOAP da ANA (inventário, telemétrica e série convencional de cotas) e XML 10 dias do INEA.
3. `normalize.py` — esquema canônico (`classification`, estação, timestamps local/UTC, valor original e normalizado, unidade, `gauge_reference_id`, `gauge_zero_m`, `vertical_datum`, `quality_flags`, `parser_version`, `source_hash_sha256`), ordenação cronológica e deduplicação idempotente com preferência para registros consistidos (`NivelConsistencia=2`).
4. `qc.py` — frequência observada, lacunas, duplicações, preservação explícita de valores extremos (`extreme_high_preserved`), detecção de episódios constantes (`suspect_flatline` >= 24 h), comparação convencional × telemétrica e matriz de sobreposição temporal.
5. `events.py` — detecção de eventos candidatos (`>= 240 cm` em `58790002`, fusão de lacunas `< 72 h`) com status simultâneo das estações a montante (`58788600` e `58770000`).
6. `pilot.py` — alinhamento horário estritamente causal (`aligned_hourly_rio_pomba.csv`), correlação cruzada por defasagem (`0..16 h`), análise de viabilidade por horizonte (`+1 h .. +10 h`) e piloto exploratório B0/B1 com divisão cronológica.
7. `pipeline.py` — orquestrador CLI, identificador não circular de código (`compute_code_identity` com `git_base_commit`, estado `dirty` e `pipeline_fingerprint_sha256` sobre `scripts/research/hydrology/*.py`) e gerador/verificador de manifestos SHA-256 em `data/metadata/hydrology/`.

## Execução

### ANA cota 58790002, demonstração local

Em uma worktree Windows com Python 3.11+, gere a série no diretório temporário de D:.

```powershell
. 'D:/programations/_operacoes/armazenamento/Usar-Programations.ps1' -Project floodsim
python -B -m scripts.research.hydrology.import_ana_stage --name demo
```

O envelope sintético fornece `classification`, `sourceOffset`, `receivedAt` e `items` com o formato de cota do [manual ANA](https://www.gov.br/ana/pt-br/assuntos/monitoramento-e-eventos-criticos/monitoramento-hidrologico/orientacoes-manuais/manuais/manual-hidrowebservice_publica.pdf/view). A cadência de 15 min e o offset -03:00 são hipóteses da fixture. A importação registra unidade, QC, SHA-256 do lote e os instantes de medição, atualização na fonte e recepção. Uma atualização mais recente substitui a anterior. Repetições idênticas e versões antigas preservam os bytes; conflitos de mesma atualização abortam. O snapshot é substituído atomicamente após validação do lote, em execução local com um gravador.

O JSON contém `points` no formato de hidrográficos, `records` com proveniência e `gaps` entre timestamps acima da cadência. Uma cota nula permanece nula, sem preenchimento, e zero permanece medido. Na interface, abra **Histórico → Reproduzir série sintética no Histórico** e selecione esse JSON.
O navegador lê um recorte de até 24 horas, sem enviar o arquivo ao servidor. O gráfico sintético
usa a régua de teste e fica independente dos limiares oficiais, do INEA e do mapa SGB.

Uma resposta oficial previamente autorizada pode ser validada sem importar as medições:

```ash
python -B -m scripts.research.hydrology.import_ana_stage --validate-observed < resposta-oficial.json
```

O comando recebe a resposta pela entrada padrão. O resumo contém procedência,
identidade da estação, contagens, intervalos e disponibilidade dos horários de atualização.
Quando a fonte omite o fuso, a validação preserva essa lacuna. O modo de validação não grava
artefatos nem transforma a resposta oficial em um arquivo de demonstração.

```bash
# Verificar integridade dos 98 artefatos registrados em run_manifest.json sem sobrescrever o manifesto
python -m scripts.research.hydrology.pipeline --verify-only

# Reprodução offline determinística a partir de data/raw/hydrology/ + verificação SHA-256 (gera manifesto schema v2 com code_identity)
python -m scripts.research.hydrology.pipeline --mode offline --verify-manifest

# Aquisição completa (2020-01-01 a 2026-11-24) + normalização + QC + eventos + piloto + manifesto
python -m scripts.research.hydrology.pipeline --mode full --verify-manifest

# Suíte de testes determinísticos (offline, com fixtures sintéticas rotuladas)
python -m unittest discover -s tests/research -v
```

## Preservação de Dados, Recuperação e Backup Verificável

Os dados volumosos da execução original do `EXP-2026-001` (~`554,67 MB`) permanecem fora do Git conforme política do repositório. Os `98` hashes SHA-256 históricos registrados em `data/metadata/hydrology/run_manifest.json` são preservados sem alteração até que haja acesso ao armazenamento local original (`BLOCKED_LOCAL_DATA` em ambiente Cloud).

### Arquivos esperados e caminhos relativos

1. **Entradas brutas (`88` arquivos XML + índice local, fora do Git):**
   - `data/raw/hydrology/acquisition_index.json`
   - `data/raw/hydrology/ana/inventory/rio_pomba_telemetric.xml`
   - `data/raw/hydrology/ana/inventory/padua_pluviometers.xml`
   - `data/raw/hydrology/ana/telemetric/{58790002,58788600,58770000}/YYYY-MM-DD_YYYY-MM-DD.xml` (`84` blocos de 90 dias, `2020-01-01` a `2026-11-24`)
   - `data/raw/hydrology/ana/conventional/58790002_cotas_2020_2025.xml`
   - `data/raw/hydrology/inea/21304212020_10days_snapshot.xml`
2. **Saídas processadas (`5` CSVs, fora do Git):**
   - `data/processed/hydrology/58790002_normalized.csv`
   - `data/processed/hydrology/58788600_normalized.csv`
   - `data/processed/hydrology/58770000_normalized.csv`
   - `data/processed/hydrology/INEA-213042120_normalized.csv`
   - `data/processed/hydrology/aligned_hourly_rio_pomba.csv`
3. **Metadados e manifestos versionados no Git (`6` arquivos JSON):**
   - `data/metadata/hydrology/run_manifest.json` (âncora histórica de `98` SHA-256)
   - `data/metadata/hydrology/station_inventory.json`
   - `data/metadata/hydrology/source_access_audit.json`
   - `data/metadata/hydrology/quality_report.json`
   - `data/metadata/hydrology/candidate_events.json`
   - `data/metadata/hydrology/feasibility_pilot_report.json`

### Procedimento de verificação e recuperação futura

1. Restaurar `data/raw/hydrology/` e `data/processed/hydrology/` em uma estação com Python `>= 3.11` (apenas stdlib).
2. Executar verificação somente leitura contra o manifesto histórico preservado:
   ```bash
   python -m scripts.research.hydrology.pipeline --verify-only
   ```
3. Somente após confirmar os `88` arquivos brutos intactos, reexecutar em modo offline para validar reprodução integral e gerar manifesto `schema_version: 2` com `code_identity`:
   ```bash
   python -m scripts.research.hydrology.pipeline --mode offline --verify-manifest
   ```

### Seleção local de telemetria ANA SOAP e planejamento de lacunas

Execute a partir do checkout do código. O argumento `--repo-root` aponta para a raiz da cópia privada que contém `data/`. Confira primeiro o manifesto sem executar a etapa de aquisição ou sobrescrever a cópia.

```powershell
python -B -m scripts.research.hydrology.pipeline --repo-root .worktrees/historical-hydro --verify-only
python -B -m scripts.research.hydrology.archive_selection --repo-root .worktrees/historical-hydro --station 58790002 --variable stage_cm --start 2020-01-01T03:00:00Z --end 2026-11-25T03:00:00Z --as-of 2026-12-26T00:00:00Z --plan-backfill
python -B -m unittest discover -s tests/research -p test_archive_selection.py -v
```

O comando imprime apenas o manifesto da seleção e o plano opcional. As amostras ficam em memória para pesquisa local via `select_dataset(root, Query(...)).samples`. O manifesto inclui hashes SHA-256 do manifesto original, do CSV, do seletor e das amostras ordenadas em JSON canônico com LF. O seletor confere também os XML da estação, unidades, classificação, identidade da origem, revisão do parser e contagem de linhas. Não envia dados nem gera arquivos no acervo.

- Escopo restrito aos CSVs normalizados `ANA_RHN_SOAP` de `58790002`, `58788600` ou `58770000`, uma variável por vez (`stage_cm`, `rainfall_mm` ou `discharge_m3s`). Mantém a interpretação UTC já existente nesse acervo. A confirmação sobre o HidroWebService não reinterpreta esta família. Não soma janelas de chuva nem estima vazão.
- Janela UTC `[start,end)`, alinhada à grade nominal da estação. O corte `--as-of` deve cobrir a janela **e a geração do arquivo**, incluindo as revisões da série. A rotina rejeita uso anterior à disponibilidade comprovada. Um recorte retrospectivo não comprova quais dados estavam disponíveis a cada emissão de previsão.
- `soap-selection-v1` preserva zero, extremos marcados, revisões resolvidas, duplicatas colapsadas e registros reordenados. Exclui da seleção valores ausentes, não finitos, fora da grade, posteriores à coleta e registros com outras marcas, inclusive conflitos e suspeita de sinal travado. O original permanece íntegro. Cobertura é a fração de posições nominais aceitas. As lacunas incluem as bordas e não são interpoladas.
- Só para `58790002`, `--plan-backfill` propõe janelas UTC de até 24 h **fora dos períodos de consulta já arquivados**, tomando as datas inclusivas dos XML como dias civis de São Paulo. A ausência de uma amostra dentro de um arquivo verificado não autoriza nova consulta. Para priorizar um evento, delimite seu recorte com `--start` e `--end`.
- Para retomar, use `--checkpoint caminho-privado.json` com o objeto `plan` da saída anterior. Preserve `plan_id` e registre em `status_by_id` apenas os identificadores com resultado comprovado. `complete` e `empty` saem da fila. `failed` permanece pendente. O planejador não acessa a rede nem reserva orçamento. Uma futura execução exige autorização, endpoint validado para o período e reserva prévia no coletor compartilhado.

### Procedimento de backup verificável (condicionado às permissões de armazenamento)

- **Pré-condição legal/governança:** confirmar se as permissões de armazenamento e eventual cópia em nuvem/mídia externa são compatíveis com os termos de cada fonte (especialmente o snapshot INEA `213042120`, cujo armazenamento/redistribuição permanece pendente de confirmação formal).
- **Fluxo verificável (sem upload para o Git):**
  1. Validar localmente com `--verify-only` antes da cópia.
  2. Empacotar `data/raw/hydrology/` e `data/processed/hydrology/` junto com uma cópia de `data/metadata/hydrology/run_manifest.json` em armazenamento controlado pelo mantenedor (ex.: mídia local/Drive institucional privado, nunca repositório público).
  3. Registrar o SHA-256 do arquivo de backup após a transferência e validar uma restauração de teste com `--verify-only`.
## Importação privada do histórico INEA

Use apenas a cópia oficial obtida e verificada, em uma pasta privada fora do Git. O importador não consulta a rede. Para cada planilha, confira o nome e registre o SHA-256 no momento da aquisição. A vinculação à estação vem do inventário institucional e do arquivo conferido, pois o cabeçalho das abas não identifica sozinho a estação.

| Planilha | Estação INEA | Referência ANA fluviométrica | Referência ANA pluviométrica |
| --- | --- | --- | --- |
| Santo Antonio de Pádua.xlsx | `INEA-213042120` | `58774000` | `2141094` |
| Ponte Paraoquena.xlsx | `INEA-BE7176FE` | `58789000` | `2142083` |

```powershell
& 'D:/programations/_operacoes/armazenamento/Usar-Programations.ps1' -Project floodsim
$env:FLOODSIM_PRIVATE_INEA_DIR = 'D:/caminho-privado'
python -m scripts.research.hydrology.import_inea_history "D:/caminho-privado/Ponte Paraoquena.xlsx" "D:/caminho-privado/ponte.sqlite" --station INEA-BE7176FE --sha256 DIGEST_CONFERIDO
python -m unittest tests.research.test_inea_history_import -v
```

O SQLite é novo, com tabelas `provenance` e `source_rows` e a visão `normalized`. A origem é rastreável via SHA-256, aba, linha e valor original da célula de tempo. Nível bruto e corrigido ficam separados e passam de m para cm. Zero permanece zero e célula sem valor numérico fica nula. O importador preserva classificações reconhecidas, sem interpretar comentários livres. Chuva fica fora deste recorte. A referência vertical continua específica da estação e pendente de confirmação.

Em 2015 e anos posteriores, cabeçalhos com UTC/GMT recebem carimbo UTC. Seriais Excel são arredondados ao segundo para evitar erros de representação. Até 2014 o importador preserva o relógio apresentado na planilha sem atribuir offset. As abas iniciais de Ponte têm cabeçalho UTC em conflito com a orientação institucional de horário local. A aba 2013 de Pádua tem registros de 2014 na auditoria anterior. O importador conserva os carimbos de 2014 e contabiliza a divergência sem rotular os registros como 2013. Esses períodos, e abas posteriores sem marca explícita, ficam fora da visão UTC até validação. A visão UTC consolida duplicatas iguais, mantém o vínculo com as linhas originais e anula as cotas em conflitos. Lacunas são medidas por intervalos entre registros com valores, sem interpolação.

O resumo do comando distingue a primeira/última célula marcada da primeira/última linha com nível numérico. O banco e o resumo permanecem em ambiente privado. A validação das permissões e do destino cabe à coordenação antes de qualquer uso da saída na aplicação ou na hospedagem.

### Consulta local privada do acervo INEA

A versão padrão do app não tem rota de leitura do acervo. Para o ensaio autorizado, compile o app e prepare uma cópia de execução com `.next`, `public`, `package.json` e dependências disponíveis em um diretório de D: fora do Git. Não coloque os bancos nessa cópia. Em PowerShell, na pasta de execução:

```powershell
$env:FLOODSIM_PRIVATE_INEA = '1'
node D:/programations/padua-floodsim-official-collection/scripts/run-private-inea-history.mjs `
  'D:/pasta-privada/ponte-entrega.sqlite' DIGEST_PONTE `
  'D:/pasta-privada/padua-drive-import.sqlite' DIGEST_PADUA
```

Abra `http://127.0.0.1:3177` e selecione **Histórico → INEA · Histórico privado**. A seleção de estação alterna entre os bancos verificados de Ponte Paraoquena (`INEA-BE7176FE`) e Santo Antônio de Pádua (`INEA-213042120`), mantendo a seleção diária em UTC com cotas bruta e corrigida, lacunas, conflitos e classificação disponível. A leitura exige a origem local exata e os bancos verificados, abertos somente para leitura. O navegador recebe um dia por consulta e o endpoint não permite cache. Não use proxy, túnel ou hospedagem. Pare o processo e retire a variável para desativar o acesso. O TEST acadêmico e o servidor normal não incluem esse leitor.
