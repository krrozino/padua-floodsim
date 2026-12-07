# TEST acadêmico sintético

A variante abre o Histórico com dois eventos e duas estações fictícias para explorar filtros, comparação e fichas Markdown. O replay usa uma série fixa de 15 minutos. O Rio Agora gera 96 posições em memória, com zero válido e lacuna. O endpoint INEA responde 503. O TEST sintético não inclui mapa, upload de séries nem replay de eventos reais.

O gerador copia apenas as entradas explícitas de `scripts/build-academic-test.mjs` para um diretório vazio fora da worktree. A página e a rota desse diretório substituem as entradas de pesquisa. O catálogo histórico, seus importadores, os provedores ativos e os documentos de terceiros ficam fora dessa compilação. As fichas citam apenas os eventos e estações fictícios.

Em PowerShell, a partir da worktree, com Node.js 24 e dependências já instaladas em D:

```powershell
& 'D:/programations/_operacoes/armazenamento/Usar-Programations.ps1' -Project floodsim
$proof = 'D:/programations/_tmp/floodsim/academic-test-synthetic'
New-Item -ItemType Directory -Path $proof | Out-Null
node scripts/build-academic-test.mjs "$proof/stage"
& scripts/package-academic-test.ps1 -Stage "$proof/stage" -Archive "$proof/test.tar" -Extracted "$proof/runtime"
Push-Location "$proof/runtime"
$env:NEXT_TELEMETRY_DISABLED = '1'
npm ci --offline --ignore-scripts --no-audit --no-fund
node node_modules/next/dist/bin/next build --webpack
Pop-Location
node scripts/verify-academic-test.mjs "$proof/runtime"
$env:FLOODSIM_ACADEMIC_RECEIPT = "$proof/test.tar.receipt.json"
node node_modules/@playwright/test/cli.js test --config playwright.academic-test.config.ts
```

O pacote contém fonte e lock. A instalação cria as dependências na própria extração, sem junção e sem executar scripts de instalação. A opção `--offline` exige que o cache npm em D: já contenha os pacotes da plataforma. O manifesto `academic-inputs.json` registra caminhos e hashes das entradas. O verificador confere a lista e os bytes antes da instalação e inspeciona as saídas do servidor, do navegador e os rastros de dependências depois do build. O recibo associa o SHA-256 do arquivo à pasta extraída e ao manifesto. O teste recusa recibo com digest ou identificador de build divergente. O Edge usa loopback, com saídas bloqueadas no navegador e no servidor. Os testes iniciam o servidor com flags de modo observado e INEA ativo para comprovar que essas opções não mudam o comportamento da variante.

Para explorar a extração já compilada, entre em `$proof/runtime` e rode `node node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 3057`. Os binários de dependências ficam na instalação local, sujeitos aos seus avisos e licenças. O arquivo TAR leva a fonte, a lista de dependências e os avisos de autoria. `NOTICE.md` registra que o projeto ainda não adotou licença de código aberto. A prova local usa Windows x64 e Node 24. Em outro destino, use a pasta de fonte extraída como raiz de build, confira o resultado no sistema e na arquitetura do destino e confirme direitos, proteção e franquia. O build normal da pesquisa continua na raiz do repositório.

Na validação do destino, use explicitamente a instalação pelo lock com `--ignore-scripts` e o build direto pelo Next conforme o roteiro. Os atalhos npm da raiz de pesquisa incluem tarefas de preparação do mapa que ficam fora desta variante. O identificador de build deriva do manifesto. Os arquivos gerados pelo Next podem diferir entre compilações do mesmo TAR.
