param(
  [string]$OutDir = '',
  [switch]$NoZip,
  [string[]]$ForbiddenMarker = @()
)

# 生成免安装便携版：Electron 运行时 + resources/app（不含任何本机配置与个人材料）
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-portable.ps1

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
if (-not $OutDir) { $OutDir = Join-Path $root 'dist' }
$appName = '面试助手'
$electronDist = Join-Path $root 'node_modules\electron\dist'

if (-not (Test-Path -LiteralPath $electronDist)) {
  throw "Electron 运行时不存在：$electronDist（先在项目根目录执行 npm install）"
}

$pkg = Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$OutDir = (Resolve-Path -LiteralPath $OutDir).ProviderPath
$folderName = "$appName-win32-x64"
$target = Join-Path $OutDir $folderName
$previous = Join-Path $OutDir ".$folderName.previous"
$stage = Join-Path $OutDir ('.portable-build-' + [Guid]::NewGuid().ToString('N'))
$stagedTarget = Join-Path $stage $folderName
$liveData = Join-Path $target 'data'
$previousData = Join-Path $previous 'data'
$zipName = "面试助手-$($pkg.version)-win64.zip"
$zip = Join-Path $OutDir $zipName
$stagedZip = Join-Path $stage $zipName
$lockPath = Join-Path $OutDir '.build-portable.lock'
$buildLock = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None')

function Remove-BuildFolder([string]$folder) {
  if (-not (Test-Path -LiteralPath $folder)) { return }
  $resolved = Get-Item -LiteralPath $folder -Force
  if (-not $resolved.PSIsContainer -or $resolved.Parent.FullName -ne $OutDir -or
      $resolved.FullName -ne $folder -or ($resolved.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw "无法安全清理构建目录：$folder"
  }
  [IO.Directory]::Delete($resolved.FullName, $true)
}

try {
  # Recover the previous version if publishing was interrupted.
  if (Test-Path -LiteralPath $previous) {
    if (-not (Test-Path -LiteralPath $target)) {
      [IO.Directory]::Move($previous, $target)
    } elseif (Test-Path -LiteralPath $previousData) {
      if (Test-Path -LiteralPath $liveData) {
        throw "发现两份便携数据，请先核对这两个目录：$liveData 和 $previousData"
      }
      [IO.Directory]::Move($previousData, $liveData)
    }
    Remove-BuildFolder $previous
  }

  # 1) Build and verify a clean release before touching the installed copy.
  New-Item -ItemType Directory -Path $stagedTarget -Force | Out-Null
  Get-ChildItem -LiteralPath $electronDist -Force | ForEach-Object {
    Copy-Item -LiteralPath $_.FullName -Destination $stagedTarget -Recurse -Force
  }
  $defaultApp = Join-Path $stagedTarget 'resources\default_app.asar'
  if (Test-Path -LiteralPath $defaultApp) { Remove-Item -LiteralPath $defaultApp -Force }

  # 2) 可执行文件名改成产品名
  Rename-Item -LiteralPath (Join-Path $stagedTarget 'electron.exe') -NewName "$appName.exe"

  # 3) 应用目录：只放运行时真正需要的东西
  $appDir = Join-Path $stagedTarget 'resources\app'
  New-Item -ItemType Directory -Force -Path $appDir | Out-Null
  Copy-Item -LiteralPath (Join-Path $root 'src') -Destination $appDir -Recurse -Force
  Copy-Item -LiteralPath (Join-Path $root 'assets') -Destination $appDir -Recurse -Force

  $scriptDir = Join-Path $appDir 'scripts'
  New-Item -ItemType Directory -Force -Path $scriptDir | Out-Null
  foreach ($name in @('start-local-asr.ps1', 'stop-local-asr.ps1', 'win-ocr.ps1')) {
    Copy-Item -LiteralPath (Join-Path $root "scripts\$name") -Destination (Join-Path $scriptDir $name) -Force
  }

  # 4) 本地说明按文件选取，公开仓库提供 README 作为使用说明
  $usageGuide = Join-Path $root 'docs\面试助手使用说明.md'
  if (-not (Test-Path -LiteralPath $usageGuide -PathType Leaf)) {
    $usageGuide = Join-Path $root 'README.md'
  }
  Copy-Item -LiteralPath $usageGuide -Destination (Join-Path $stagedTarget '使用说明.md') -Force
  $quickStart = Join-Path $root 'docs\使用说明-快速开始.txt'
  if (Test-Path -LiteralPath $quickStart -PathType Leaf) {
    Copy-Item -LiteralPath $quickStart -Destination (Join-Path $stagedTarget '快速开始.txt') -Force
  }

  # 4.5) 便携数据目录：exe 同级存在 data 目录时，应用会把配置/历史/题库/向量/截图/日志写在这里
  $dataDir = Join-Path $stagedTarget 'data'
  New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
  $dataNote = @'
便携版数据目录
================
本目录存在时，面试助手会把配置、历史记录、题库、向量索引、截图与日志都保存在这里，
不再写入 %APPDATA% 下的用户数据目录。

- 换电脑：把整个文件夹拷过去即可，配置和题库跟着走。
- 发给别人：先清空本目录（或只发 zip 压缩包），否则你的配置、Key 和题库会一起发出去。
- 想改回默认位置：删除本目录即可。
'@
  [System.IO.File]::WriteAllText((Join-Path $dataDir '说明.txt'), $dataNote, (New-Object System.Text.UTF8Encoding($true)))

  # 5) package.json 只保留运行时字段（UTF-8 无 BOM，避免 JSON 解析失败）
  $runtime = [ordered]@{
    name        = $pkg.name
    productName = $pkg.productName
    version     = $pkg.version
    private     = $pkg.private
    type        = $pkg.type
    main        = $pkg.main
    description = $pkg.description
    author      = $pkg.author
    license     = $pkg.license
  }
  if ($pkg.repository) { $runtime.repository = $pkg.repository }
  $json = ($runtime | ConvertTo-Json -Depth 5) + "`n"
  [System.IO.File]::WriteAllText((Join-Path $appDir 'package.json'), $json, (New-Object System.Text.UTF8Encoding($false)))

  # 6) 自检：包内不允许出现本机数据文件
  $forbidden = @('config.json', 'knowledge-base.json', 'knowledge-vectors.json', 'history.json', '.env', 'secrets.json', 'model-presets.json', 'model-presets.json.bak')
  $hits = Get-ChildItem -LiteralPath $stagedTarget -Recurse -File -Force | Where-Object {
    $forbidden -contains $_.Name -or $_.Name -like 'model-presets.broken-*.json'
  }
  if ($hits) { throw ("包内出现本机数据文件：" + (($hits | ForEach-Object { $_.FullName }) -join ', ')) }

  # 7) 自检：扫描调用方通过 -ForbiddenMarker 指定的敏感标记
  $textExt = @('.mjs', '.cjs', '.js', '.json', '.html', '.css', '.md', '.txt', '.ps1', '.cmd', '.vbs')
  $markerHits = @()
  foreach ($marker in $ForbiddenMarker) {
    if (-not $marker) { continue }
    $found = Get-ChildItem -LiteralPath $stagedTarget -Recurse -File -Force |
      Where-Object { $textExt -contains $_.Extension } |
      Select-String -SimpleMatch -Pattern $marker -ErrorAction SilentlyContinue
    if ($found) { $markerHits += ($found | ForEach-Object { "$marker => " + $_.Path }) }
  }
  if ($markerHits) { throw ("包内出现敏感标记：" + ($markerHits -join ' | ')) }

  $files = Get-ChildItem -LiteralPath $stagedTarget -Recurse -File -Force
  $sizeMb = [Math]::Round((($files | Measure-Object -Property Length -Sum).Sum / 1MB), 1)

  # ZIP is made while data/ only contains the distribution note.
  if (-not $NoZip) {
    Compress-Archive -LiteralPath $stagedTarget -DestinationPath $stagedZip -CompressionLevel Optimal
  }

  $hasPrevious = Test-Path -LiteralPath $target
  $hasData = Test-Path -LiteralPath $liveData
  if ($hasPrevious) {
    $existing = Get-Item -LiteralPath $target -Force
    if (-not $existing.PSIsContainer -or ($existing.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw "构建目标必须是普通目录：$target"
    }
    if ($hasData) {
      if (-not (Test-Path -LiteralPath $liveData -PathType Container)) {
        throw "便携数据路径必须是目录：$liveData"
      }
      Remove-Item -LiteralPath (Join-Path $dataDir '说明.txt')
      [IO.Directory]::Delete($dataDir)
    }
    [IO.Directory]::Move($target, $previous)
  }

  $published = $false
  try {
    [IO.Directory]::Move($stagedTarget, $target)
    $published = $true
    if ($hasData) { [IO.Directory]::Move($previousData, $liveData) }
  } catch {
    if ($published) { [IO.Directory]::Move($target, $stagedTarget) }
    if ($hasPrevious) { [IO.Directory]::Move($previous, $target) }
    throw
  }
  Remove-BuildFolder $previous

  Write-Output ("TARGET {0}  files={1}  size={2}MB" -f $target, $files.Count, $sizeMb)
  Write-Output ("APP    {0}" -f (Join-Path $target 'resources\app'))
  Write-Output ("EXE    {0}" -f (Join-Path $target "$appName.exe"))
  Write-Output ("DATA   {0}" -f $liveData)
  if (-not $NoZip) {
    if (Test-Path -LiteralPath $zip) {
      [IO.File]::Replace($stagedZip, $zip, (Join-Path $stage 'previous.zip'))
    } else {
      [IO.File]::Move($stagedZip, $zip)
    }
    $zipMb = [Math]::Round(((Get-Item -LiteralPath $zip).Length / 1MB), 1)
    Write-Output ("ZIP    {0}  size={1}MB" -f $zip, $zipMb)
  }
} finally {
  try { Remove-BuildFolder $stage } finally { $buildLock.Dispose() }
}
