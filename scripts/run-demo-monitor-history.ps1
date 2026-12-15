param()
$ErrorActionPreference = "Stop"
. "D:/programations/_operacoes/armazenamento/Usar-Programations.ps1" -Project floodsim
Push-Location (Resolve-Path "$PSScriptRoot/..")
try {
  npx next build --webpack
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  if (-not $env:PLAYWRIGHT_CHANNEL) { $env:PLAYWRIGHT_CHANNEL = "msedge" }
  npx playwright test --config=playwright.demo-composition.config.ts
  exit $LASTEXITCODE
} finally {
  Pop-Location
}
