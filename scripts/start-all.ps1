param(
  [switch]$Dev
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$electron = Join-Path $root 'node_modules\electron\dist\electron.exe'

if (-not (Test-Path -LiteralPath $electron)) {
  throw "Electron not found: $electron. Run npm install first."
}

$appArgs = @('.')
if ($Dev) {
  $appArgs += '--dev'
}

$app = Start-Process `
  -FilePath $electron `
  -ArgumentList $appArgs `
  -WorkingDirectory $root `
  -PassThru

Start-Sleep -Milliseconds 1200
$app.Refresh()
if ($app.HasExited) {
  Write-Output "APP_LAUNCH_REQUESTED pid=$($app.Id) (already running or exited)"
} else {
  Write-Output "APP_STARTED pid=$($app.Id)"
}
