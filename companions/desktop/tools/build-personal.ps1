[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$Destination,
  [ValidateSet('Local','Hosted','Both')][string]$Target = 'Both'
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$output = [IO.Path]::GetFullPath($Destination)
$artifacts = [IO.Path]::GetFullPath((Join-Path $root 'artifacts')) + '\'
if (!$output.StartsWith($artifacts, [StringComparison]::OrdinalIgnoreCase)) {
  throw 'Choose a dedicated build folder inside the ignored artifacts directory.'
}
$priorConfig = $env:TAURI_CONFIG
Push-Location -LiteralPath $root
try {
  New-Item -ItemType Directory -Path $output -Force | Out-Null
  & npm.cmd run build
  if ($LASTEXITCODE -ne 0) { throw 'Frontend build failed.' }
  foreach ($mode in @('Local','Hosted')) {
    if ($Target -ne 'Both' -and $Target -ne $mode) { continue }
    $features = 'desktop,custom-protocol'
    $config = Get-Content -Raw -Encoding utf8 -LiteralPath 'src-tauri\tauri.conf.json' | ConvertFrom-Json
    $config.app.windows[0].title = "OmniList Desktop - $mode"
    if ($mode -eq 'Local') {
      $features += ',personal-local'
      $config.identifier += '.local'
      $config.productName += ' Local'
      $config.app.windows[0].title = 'OmniList Desktop - This PC'
    }
    $env:TAURI_CONFIG = @{ identifier = $config.identifier; productName = $config.productName
      app = @{ windows = $config.app.windows } } | ConvertTo-Json -Compress -Depth 12
    & cargo build --locked --offline --release --manifest-path src-tauri/Cargo.toml --bin omnilist-desktop --no-default-features --features $features
    if ($LASTEXITCODE -ne 0) { throw "Desktop $mode build failed." }
    $path = Join-Path $output "OmniList-$mode.exe"
    Copy-Item -LiteralPath 'src-tauri\target\release\omnilist-desktop.exe' -Destination $path -Force
    Get-FileHash -LiteralPath $path -Algorithm SHA256
  }
} finally {
  $env:TAURI_CONFIG = $priorConfig
  Pop-Location
}
