param(
  [Parameter(Mandatory)][string]$Stage,
  [Parameter(Mandatory)][string]$Archive,
  [Parameter(Mandatory)][string]$Extracted
)

$ErrorActionPreference = 'Stop'
if ([IO.Path]::GetExtension($Archive) -ne '.tar') {
  throw 'Use a extensão .tar para preservar o formato reproduzível sem metadados de compressão.'
}
if ((Test-Path -LiteralPath $Archive) -or (Test-Path -LiteralPath $Extracted)) {
  throw 'Escolha saídas novas para o pacote e para a extração.'
}
$verifier = Join-Path $PSScriptRoot 'verify-academic-test.mjs'
node $verifier $Stage --source
if ($LASTEXITCODE) { throw 'Entrada de compilação inválida.' }

$manifest = Get-Content -Raw -LiteralPath (Join-Path $Stage 'academic-inputs.json') | ConvertFrom-Json
$members = @('academic-inputs.json') + @($manifest.path)
tar.exe --format ustar --uid 0 --gid 0 --uname root --gname root -cf $Archive -C $Stage @members
if ($LASTEXITCODE) { throw 'Falha ao criar o pacote.' }
$digest = (Get-FileHash -Algorithm SHA256 -LiteralPath $Archive).Hash.ToLowerInvariant()

New-Item -ItemType Directory -Path $Extracted | Out-Null
tar.exe -xf $Archive -C $Extracted
if ($LASTEXITCODE) { throw 'Falha ao extrair o pacote.' }
node $verifier $Extracted --source
if ($LASTEXITCODE) { throw 'Conteúdo extraído inválido.' }

[ordered]@{
  archive = (Resolve-Path -LiteralPath $Archive).Path
  sha256 = $digest
  extracted = (Resolve-Path -LiteralPath $Extracted).Path
  manifestSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $Extracted 'academic-inputs.json')).Hash.ToLowerInvariant()
} | ConvertTo-Json | Set-Content -Encoding UTF8 "$Archive.receipt.json"
Write-Output $digest
