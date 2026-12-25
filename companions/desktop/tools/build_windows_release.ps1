param(
    [Parameter(Mandatory)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version,
    [Parameter(Mandatory)][string]$OutputDirectory,
    [ValidateSet('Production', 'Verification')][string]$Channel = 'Production',
    [switch]$InitializeSigner
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$store = Join-Path $env:LOCALAPPDATA 'OmniListDesktopReleaseSigning'
$key = Join-Path $store 'windows-updater.key'
$public = "$key.pub"
$protectedPassword = Join-Path $store 'windows-updater-password.dpapi'
$tauri = Join-Path $repo 'node_modules/@tauri-apps/cli/tauri.js'
$branch = if ($Channel -eq 'Production') { 'omnilist-desktop-updates' } else { 'omnilist-desktop-verification' }
$feed = "https://raw.githubusercontent.com/rebelshadowrm/OmniList-MEVN/$branch/windows/x86_64/latest.json"

if ($InitializeSigner) {
    if (Test-Path -LiteralPath $store) { throw 'The signing store already exists. Resolve it without replacing the signer.' }
    New-Item -ItemType Directory -Path $store | Out-Null
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    & icacls $store /inheritance:r /grant:r "*${sid}:(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not protect the OmniList release signing directory.' }
    $random = [Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $bytes = New-Object byte[] 32
        $random.GetBytes($bytes)
        $password = [Convert]::ToBase64String($bytes)
        & node $tauri signer generate --ci --password $password --write-keys $key 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not create the OmniList updater signing key.' }
        ConvertTo-SecureString -AsPlainText -Force $password | ConvertFrom-SecureString |
            Set-Content -LiteralPath $protectedPassword -Encoding ascii
    } finally {
        [Array]::Clear($bytes, 0, $bytes.Length)
        Remove-Variable password -ErrorAction SilentlyContinue
        $random.Dispose()
    }
}

foreach ($item in @($key, $public, $protectedPassword)) {
    $file = Get-Item -LiteralPath $item
    if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Expected regular signing files backed by the original Windows user.'
    }
}
$publicKey = (Get-Content -LiteralPath $public -Raw).Trim()
$password = (Get-Content -LiteralPath $protectedPassword -Raw).Trim() | ConvertTo-SecureString
$out = [IO.Path]::GetFullPath($OutputDirectory)
New-Item -ItemType Directory -Force -Path $out | Out-Null
$installerName = "OmniList Desktop_${Version}_x64-setup.exe"
$outputInstaller = Join-Path $out $installerName
if ((Test-Path -LiteralPath $outputInstaller) -or (Test-Path -LiteralPath "$outputInstaller.sig")) {
    throw 'The output version already exists. Use a new directory and retain the original package.'
}
$f95Worker = & (Join-Path $PSScriptRoot 'build_f95_worker.ps1')
$resources = @{}
$resources[$f95Worker] = 'omnilist-f95-worker.exe'
$resources[(Join-Path $PSScriptRoot 'avif-parse-LICENSE.txt')] = 'avif-parse-LICENSE.txt'
$config = Join-Path ([IO.Path]::GetTempPath()) ("omnilist-release-" + [guid]::NewGuid() + '.json')
$variables = 'OMNILIST_UPDATE_FEED','TAURI_SIGNING_PRIVATE_KEY','TAURI_SIGNING_PRIVATE_KEY_PATH','TAURI_SIGNING_PRIVATE_KEY_PASSWORD'
$saved = @{}
foreach ($variable in $variables) { $saved[$variable] = [Environment]::GetEnvironmentVariable($variable, 'Process') }

Push-Location $repo
try {
    $env:OMNILIST_UPDATE_FEED = $feed
    $env:TAURI_SIGNING_PRIVATE_KEY = $key
    Remove-Item Env:TAURI_SIGNING_PRIVATE_KEY_PATH -ErrorAction SilentlyContinue
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($password)
    try { $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
    @{version = $Version; bundle = @{createUpdaterArtifacts = $true; resources = $resources}; plugins = @{updater = @{pubkey = $publicKey}}} |
        ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $config -Encoding ascii
    & npm.cmd run tauri -- build --bundles nsis --config $config -- --bin omnilist-desktop --locked
    if ($LASTEXITCODE -ne 0) { throw 'Windows release build failed.' }
    $installer = Join-Path (Join-Path $repo 'src-tauri/target/release/bundle/nsis') $installerName
    if ((Get-Item -LiteralPath "$installer.sig").Length -eq 0) { throw 'Missing Tauri signature.' }
    Copy-Item -LiteralPath $installer,"$installer.sig" -Destination $out
    @{ version = $Version; channel = $Channel; feed = $feed;
       sha256 = (Get-FileHash -LiteralPath $outputInstaller -Algorithm SHA256).Hash.ToLowerInvariant() } |
        ConvertTo-Json | Set-Content -LiteralPath (Join-Path $out 'release.json') -Encoding ascii
} finally {
    Pop-Location
    foreach ($variable in $variables) { [Environment]::SetEnvironmentVariable($variable, $saved[$variable], 'Process') }
    Remove-Item -LiteralPath $config -ErrorAction SilentlyContinue
}
