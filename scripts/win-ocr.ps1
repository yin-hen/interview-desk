param(
  [Parameter(Mandatory = $true)]
  [string]$Path,
  [string]$Language = 'zh-Hans-CN'
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName System.Runtime.WindowsRuntime

[Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime] | Out-Null
[Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrEngine, Windows.Media, ContentType = WindowsRuntime] | Out-Null
[Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime] | Out-Null

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() |
  Where-Object {
    $_.Name -eq 'AsTask' -and
    $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  } |
  Select-Object -First 1)

if (-not $asTaskGeneric) {
  throw 'WinRT AsTask helper is unavailable'
}

function Await-WinRt {
  param(
    [Parameter(Mandatory = $true)] $Operation,
    [Parameter(Mandatory = $true)] [Type] $ResultType
  )

  $asTask = $script:asTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($Operation))
  $netTask.Wait(-1) | Out-Null
  if ($netTask.IsFaulted) {
    throw $netTask.Exception.GetBaseException()
  }
  return $netTask.Result
}

$started = [System.Diagnostics.Stopwatch]::StartNew()
$fullPath = [System.IO.Path]::GetFullPath($Path)
$file = Await-WinRt ([Windows.Storage.StorageFile]::GetFileFromPathAsync($fullPath)) ([Windows.Storage.StorageFile])
$stream = Await-WinRt ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])

try {
  $decoder = Await-WinRt ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = Await-WinRt ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])

  $engine = $null
  try {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage(
      [Windows.Globalization.Language]::new($Language)
    )
  } catch {
    $engine = $null
  }

  if (-not $engine) {
    $langPrefix = ($Language -split '-')[0]
    $available = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages
    $fallback = $null
    if ($langPrefix) {
      $fallback = $available |
        Where-Object { $_.LanguageTag -like "$langPrefix*" } |
        Select-Object -First 1
    }
    if (-not $fallback) {
      $fallback = $available |
        Where-Object { $_.LanguageTag -like 'zh-Hans*' } |
        Select-Object -First 1
    }
    if ($fallback) {
      $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($fallback)
    }
  }
  if (-not $engine) {
    throw "No OCR recognizer is installed for $Language"
  }

  $result = Await-WinRt ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
  $lines = @()

  foreach ($line in $result.Lines) {
    $x = [double]::MaxValue
    $y = [double]::MaxValue
    $right = 0.0
    $bottom = 0.0
    foreach ($word in $line.Words) {
      $rect = $word.BoundingRect
      $x = [Math]::Min($x, $rect.X)
      $y = [Math]::Min($y, $rect.Y)
      $right = [Math]::Max($right, $rect.X + $rect.Width)
      $bottom = [Math]::Max($bottom, $rect.Y + $rect.Height)
    }
    if ($x -eq [double]::MaxValue) {
      $x = 0
      $y = 0
    }
    $lines += [pscustomobject]@{
      text = $line.Text
      x = [Math]::Round($x, 1)
      y = [Math]::Round($y, 1)
      width = [Math]::Round($right - $x, 1)
      height = [Math]::Round($bottom - $y, 1)
    }
  }

  $payload = [pscustomobject]@{
    ok = $true
    language = $engine.RecognizerLanguage.LanguageTag
    text = $result.Text
    lines = $lines
    width = $bitmap.PixelWidth
    height = $bitmap.PixelHeight
    elapsedMs = $started.ElapsedMilliseconds
  }
  $payload | ConvertTo-Json -Compress -Depth 6
} finally {
  $stream.Dispose()
}
