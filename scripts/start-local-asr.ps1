param(
  [string]$Root = 'D:\Tools\whisper.cpp',
  [int]$Port = 8080,
  [string]$RunDir = '',
  [string]$Exe = '',
  [string]$Model = '',
  [string]$Language = 'zh'
)

$ErrorActionPreference = 'Stop'

$effectiveExe = if ($Exe) { $Exe } else { Join-Path $Root 'dist\Release\whisper-server.exe' }
$effectiveModel = if ($Model) { $Model } else { Join-Path $Root 'models\ggml-large-v3-turbo.bin' }
$effectiveRunDir = if ($RunDir) { $RunDir } else { Join-Path $Root 'run' }
if (-not (Test-Path -LiteralPath $effectiveExe)) {
  throw "whisper-server not found: $effectiveExe"
}
if (-not (Test-Path -LiteralPath $effectiveModel)) {
  throw "model not found: $effectiveModel"
}

function Test-LocalPort {
  param([int]$PortNumber)
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $async = $client.BeginConnect('127.0.0.1', $PortNumber, $null, $null)
    if (-not $async.AsyncWaitHandle.WaitOne(250, $false)) {
      return $false
    }
    $client.EndConnect($async)
    return $true
  } catch {
    return $false
  } finally {
    $client.Dispose()
  }
}

if (Test-LocalPort $Port) {
  Write-Output "LOCAL_ASR_ALREADY_RUNNING http://127.0.0.1:$Port/inference"
  exit 0
}

New-Item -ItemType Directory -Force -Path $effectiveRunDir | Out-Null
$stdout = Join-Path $effectiveRunDir "whisper-server-$Port.out.log"
$stderr = Join-Path $effectiveRunDir "whisper-server-$Port.err.log"
$pidFile = Join-Path $effectiveRunDir "whisper-server-$Port.pid.json"

$serverArgs = @(
  '-m', $effectiveModel,
  '--host', '127.0.0.1',
  '--port', "$Port"
)
if ($Language) {
  $serverArgs += @('--language', $Language)
}
$serverArgs += @(
  '--no-timestamps',
  '--threads', '8'
)

$process = Start-Process -FilePath $effectiveExe `
  -ArgumentList $serverArgs `
  -WorkingDirectory (Split-Path -Parent $effectiveExe) `
  -WindowStyle Hidden `
  -PassThru `
  -RedirectStandardOutput $stdout `
  -RedirectStandardError $stderr

for ($i = 0; $i -lt 90; $i++) {
  Start-Sleep -Milliseconds 300
  if (Test-LocalPort $Port) {
    $process.Refresh()
    $metadata = [ordered]@{
      version = 1
      pid = $process.Id
      startedAt = $process.StartTime.ToUniversalTime().ToString('o')
      exe = [System.IO.Path]::GetFullPath($effectiveExe)
      root = [System.IO.Path]::GetFullPath($Root)
      runDir = [System.IO.Path]::GetFullPath($effectiveRunDir)
      port = $Port
      token = [guid]::NewGuid().ToString('N')
    }
    $metadata | ConvertTo-Json | Set-Content -LiteralPath $pidFile -Encoding utf8
    Write-Output "LOCAL_ASR_READY http://127.0.0.1:$Port/inference pid=$($process.Id)"
    exit 0
  }
  if (-not (Get-Process -Id $process.Id -ErrorAction SilentlyContinue)) {
    break
  }
}

if (Test-Path -LiteralPath $stderr) {
  Get-Content -LiteralPath $stderr -Tail 40
}
if (Get-Process -Id $process.Id -ErrorAction SilentlyContinue) {
  Stop-Process -Id $process.Id -Force
}
throw 'whisper-server failed to start'
