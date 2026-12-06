param(
  [string]$Root = 'D:\Tools\whisper.cpp',
  [int]$Port = 0,
  [string]$RunDir = ''
)

$ErrorActionPreference = 'Stop'
$effectiveRunDir = if ($RunDir) { $RunDir } else { Join-Path $Root 'run' }

function Test-LocalPort {
  param([int]$PortNumber)
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $client.Connect('127.0.0.1', $PortNumber)
    return $true
  } catch {
    return $false
  } finally {
    $client.Dispose()
  }
}

function Stop-OwnedPidFile {
  param(
    [string]$PidFile,
    [int]$ExpectedPort
  )

  $metadata = Get-Content -LiteralPath $PidFile -Raw | ConvertFrom-Json
  if ($ExpectedPort -gt 0 -and [int]$metadata.port -ne $ExpectedPort) {
    throw 'port does not match the ownership record'
  }

  $serverPid = [int]$metadata.pid
  $process = Get-Process -Id $serverPid -ErrorAction SilentlyContinue
  if (-not $process) {
    Remove-Item -LiteralPath $PidFile -ErrorAction SilentlyContinue
    return 'not-running'
  }

  $expectedExe = [System.IO.Path]::GetFullPath([string]$metadata.exe)
  $actualExe = if ($process.Path) { [System.IO.Path]::GetFullPath($process.Path) } else { '' }
  if (-not $actualExe -or $actualExe -ine $expectedExe) {
    throw 'executable identity does not match the ownership record'
  }

  if ($metadata.startedAt) {
    $expectedStart = [DateTime]::Parse(
      [string]$metadata.startedAt,
      [Globalization.CultureInfo]::InvariantCulture,
      [Globalization.DateTimeStyles]::RoundtripKind
    ).ToUniversalTime()
    $actualStart = $process.StartTime.ToUniversalTime()
    if ([Math]::Abs(($actualStart - $expectedStart).TotalSeconds) -gt 3) {
      throw 'process start time does not match the ownership record'
    }
  }

  Stop-Process -Id $serverPid -Force
  $processGone = $false
  for ($i = 0; $i -lt 50; $i++) {
    if (-not (Get-Process -Id $serverPid -ErrorAction SilentlyContinue)) {
      $processGone = $true
      break
    }
    Start-Sleep -Milliseconds 100
  }
  if (-not $processGone) {
    throw 'process did not exit after stop request'
  }
  $portReleased = $false
  for ($i = 0; $i -lt 30; $i++) {
    if (-not (Test-LocalPort ([int]$metadata.port))) {
      $portReleased = $true
      break
    }
    Start-Sleep -Milliseconds 100
  }
  if (-not $portReleased) {
    throw 'port is still listening after process exit'
  }
  Remove-Item -LiteralPath $PidFile -ErrorAction SilentlyContinue
  return 'stopped'
}

$pidFiles = @()
if ($Port -gt 0) {
  $portPidFile = Join-Path $effectiveRunDir "whisper-server-$Port.pid.json"
  if (Test-Path -LiteralPath $portPidFile) {
    $pidFiles += $portPidFile
  } else {
    $legacyPidFile = Join-Path $effectiveRunDir 'whisper-server.pid.json'
    if (Test-Path -LiteralPath $legacyPidFile) {
      $pidFiles += $legacyPidFile
    }
  }
} elseif (Test-Path -LiteralPath $effectiveRunDir) {
  $pidFiles += Get-ChildItem -LiteralPath $effectiveRunDir -Filter 'whisper-server*.pid.json' -File |
    Select-Object -ExpandProperty FullName
}

if (-not $pidFiles.Count) {
  Write-Output 'LOCAL_ASR_NOT_RUNNING'
  exit 0
}

try {
  $stoppedCount = 0
  foreach ($pidFile in $pidFiles) {
    $outcome = Stop-OwnedPidFile -PidFile $pidFile -ExpectedPort $Port
    if ($outcome -eq 'stopped') {
      $stoppedCount += 1
    }
  }
  if ($stoppedCount -gt 0) {
    Write-Output 'LOCAL_ASR_STOPPED'
  } else {
    Write-Output 'LOCAL_ASR_NOT_RUNNING'
  }
} catch {
  Write-Output "LOCAL_ASR_NOT_OWNED $($_.Exception.Message)"
  exit 1
}
