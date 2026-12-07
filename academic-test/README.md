# TEST acadêmico sintético

A variante abre o Histórico com dois eventos e duas estações fictícias para explorar filtros, comparação e fichas Markdown. O replay usa uma série fixa de 15 minutos. O Rio Agora gera 96 posições em memória, com zero válido e lacuna. O endpoint INEA responde 503. O TEST sintético não inclui mapa, upload de séries nem replay de eventos reais.

O build copia apenas as entradas explícitas de `scripts/build-academic-test.mjs` para um diretório vazio fora da worktree. A página e a rota deste diretório substituem as entradas de pesquisa. O catálogo histórico, seus importadores, os provedores ativos e os documentos de terceiros ficam fora dessa compilação. As fichas citam apenas os eventos e estações fictícios.

Em PowerShell, a partir da worktree, com Node.js 24 e dependências já instaladas em D:

```powershell
& 'D:/programations/_operacoes/armazenamento/Usar-Programations.ps1' -Project floodsim
$proof = 'D:/programations/_tmp/floodsim/academic-test-synthetic'
New-Item -ItemType Directory -Path $proof | Out-Null
node scripts/build-academic-test.mjs "$proof/stage"
& scripts/package-academic-test.ps1 -Stage "$proof/stage" -Archive "$proof/test.tar.gz" -Extracted "$proof/runtime"
$env:FLOODSIM_ACADEMIC_RUNTIME = "$proof/runtime"
node node_modules/@playwright/test/cli.js test --config playwright.academic-test.config.ts
```

O manifesto `academic-inputs.json` registra os caminhos e hashes das entradas. O verificador lê as saídas do servidor e do navegador e confere cada referência dos rastros de dependências. O Edge usa loopback, com saídas bloqueadas no navegador e no servidor. Os testes iniciam o servidor com flags de modo observado e INEA ativo para comprovar que essas opções não mudam o comportamento da variante.

Para explorar a extração em loopback, entre em `$proof/runtime` e rode `node node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 3057`. O pacote local reutiliza as dependências instaladas a partir do lock. Qualquer futura homologação do destino precisa reconstruir pela lista de entradas e conferir o pacote resultante, direitos, proteção e franquia. O build normal da pesquisa continua na raiz do repositório.
