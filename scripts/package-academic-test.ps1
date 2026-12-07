param(
  [Parameter(Mandatory)][string]$Stage,
  [Parameter(Mandatory)][string]$Archive,
  [Parameter(Mandatory)][string]$Extracted
)

$ErrorActionPreference = 'Stop'
if ((Test-Path -LiteralPath $Archive) -or (Test-Path -LiteralPath $Extracted)) {
  throw 'Escolha saídas novas para o pacote e para a extração.'
}
$verifier = Join-Path $PSScriptRoot 'verify-academic-test.mjs'
node $verifier $Stage --rebase-traces
if ($LASTEXITCODE) { throw 'Falha na verificação da compilação.' }

tar.exe --exclude=.next/cache --exclude=.next/diagnostics --exclude=.next/trace --exclude=.next/trace-build -czf $Archive -C $Stage .next package.json academic-inputs.json tests/fixtures/hydro/ana-58790002-synthetic.json
if ($LASTEXITCODE) { throw 'Falha ao criar o pacote.' }

New-Item -ItemType Directory -Path $Extracted | Out-Null
tar.exe -xzf $Archive -C $Extracted
if ($LASTEXITCODE) { throw 'Falha ao extrair o pacote.' }

New-Item -ItemType Junction -Path (Join-Path $Extracted 'node_modules') -Target (Join-Path $Stage 'node_modules') | Out-Null
node $verifier $Extracted
if ($LASTEXITCODE) { throw 'Falha na verificação da extração.' }
Get-FileHash -Algorithm SHA256 -LiteralPath $Archive
