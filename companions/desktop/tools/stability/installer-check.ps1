# Exercise only the Windows file-use guard. No installer payload or registry changes.
# Run in PowerShell with rustc and Tauri's cached NSIS available.
param([string]$MakeNsis = (Join-Path $env:LOCALAPPDATA 'tauri\NSIS\makensis.exe'))
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$hook = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..\src-tauri\installer-safety.nsh')).Path
$compiler = (Resolve-Path -LiteralPath $MakeNsis).Path
$temp = (Get-Item -LiteralPath ([IO.Path]::GetTempPath())).FullName.TrimEnd('\')
$name = 'omnilist-installer-probe-' + [guid]::NewGuid().ToString('N')
$work = Join-Path $temp $name
$images = 'omnilist-desktop.exe','omnilist.exe','omnilist-f95-worker.exe'
$utf8 = [Text.UTF8Encoding]::new($false)

# A test peer holds only its own executable. It exits on a marker or after 20 s.
$peer = @'
fn main() {
    std::fs::write("ready", b"").unwrap();
    for _ in 0..800 {
        if std::path::Path::new("release").exists() { return }
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
}
'@

# Model Tauri's two macro call sites and its passive/quiet restart arguments.
# Suppress the GUI in every case. Call its maintenance preflight explicitly.
$probe = @'
Unicode true
SilentInstall silent
RequestExecutionLevel user
Name "OmniList file-use test"
OutFile "${MODE}.exe"
!include MUI2.nsh
!include FileFunc.nsh
!macro CheckIfAppIsRunning path name
  !error "The installer safety hook did not replace the default check"
!macroend
!include "installer-safety.nsh"
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
Section
  StrCpy $INSTDIR "$EXEDIR\app"
  !if "${MODE}" == "maintenance"
    Call OmniListBeforeMaintenance
  !else
    !insertmacro CheckIfAppIsRunning "$INSTDIR\omnilist-desktop.exe" "OmniList Desktop"
  !endif
  SetErrorLevel 0
SectionEnd
Function .onInstSuccess
  !if "${MODE}" != "remove"
    ${GetOptions} $CMDLINE "/UPDATE" $0
    IfErrors invalid
    ${GetOptions} $CMDLINE "/R" $0
    IfErrors invalid
    ${GetOptions} $CMDLINE "/ARGS" $0
    IfErrors invalid
    StrCmp $0 "" done
    StrCmp $0 '--data "other profile"' done
    invalid:
      SetErrorLevel 91
    done:
  !endif
FunctionEnd
'@

function Get-ProbeImages([string]$directory) {
    $identity = foreach ($file in Get-ChildItem -LiteralPath $directory -File -Filter '*.exe') {
        $file.Name + (Get-FileHash -Algorithm SHA256 -LiteralPath $file.FullName).Hash
    }
    return ($identity -join '|')
}

New-Item -ItemType Directory -Path $work | Out-Null
try {
    Copy-Item -LiteralPath $hook -Destination $work
    [IO.File]::WriteAllText((Join-Path $work 'probe.nsi'),$probe,$utf8)
    [IO.File]::WriteAllText((Join-Path $work 'peer.rs'),$peer,$utf8)
    $sleeper = Join-Path $work 'peer.exe'
    & rustc.exe --edition=2021 (Join-Path $work 'peer.rs') -o $sleeper
    if ($LASTEXITCODE) { throw 'Could not build the disposable peer' }
    $rows = foreach ($mode in 'passive','quiet','remove','maintenance') {
        $script = Join-Path $work 'probe.nsi'
        $expanded = & $compiler /PPO "/DMODE=$mode" $script
        if ($LASTEXITCODE -or ($expanded -match 'RmShutdown|KillProcess|RunAsUser|WriteReg|WriteUninstaller|Exec(Shell|Wait)?\s|^\s*(Delete|RMDir)\s')) {
            throw "Unexpected executable or installer action in $mode"
        }
        if ($mode -eq 'maintenance' -and @($expanded -match 'Call "?OmniListBeforeMaintenance').Count -lt 2) {
            throw 'The maintenance check was not registered with MUI'
        }
        & $compiler /V1 "/DMODE=$mode" $script
        if ($LASTEXITCODE) { throw "Could not compile $mode" }
        foreach ($test in (@('fresh','idle','grace','emptyArgs','otherFolder','partial','readOnly') + $images)) {
            $folder = Join-Path $work "$mode-$test"
            $app = Join-Path $folder 'app'
            New-Item -ItemType Directory -Path $app | Out-Null
            $check = Join-Path $folder 'check.exe'
            Copy-Item -LiteralPath (Join-Path $work "$mode.exe") -Destination $check
            foreach ($image in $images) {
                if ($test -ne 'fresh' -and !($test -eq 'partial' -and $image -eq $images[0])) {
                    Copy-Item -LiteralPath $sleeper -Destination (Join-Path $app $image)
                }
            }
            if ($test -eq 'readOnly') { (Get-Item -LiteralPath (Join-Path $app $images[0])).IsReadOnly = $true }
            $before = Get-ProbeImages $app
            $held = $null
            $release = Join-Path $folder 'release'
            try {
                if ($test -in ($images + @('grace','partial','otherFolder'))) {
                    $path = switch ($test) {
                        'otherFolder' { Join-Path $folder $images[0] }
                        'partial' { Join-Path $app $images[1] }
                        'grace' { Join-Path $app $images[0] }
                        default { Join-Path $app $test }
                    }
                    if ($test -eq 'otherFolder') { Copy-Item -LiteralPath $sleeper -Destination $path }
                    $held = Start-Process -FilePath $path -WorkingDirectory $folder -WindowStyle Hidden -PassThru
                    $deadline = [DateTime]::UtcNow.AddSeconds(5)
                    while (!(Test-Path -LiteralPath (Join-Path $folder 'ready'))) {
                        if ($held.HasExited -or [DateTime]::UtcNow -gt $deadline) { throw 'Peer did not start' }
                        Start-Sleep -Milliseconds 20
                    }
                }
                $flags = if ($mode -eq 'quiet') { '/S' } else { '/P' }
                if ($mode -ne 'remove') {
                    $flags += ' /UPDATE /R /ARGS'
                    if ($test -ne 'emptyArgs') { $flags += ' --data "other profile"' }
                }
                $watch = [Diagnostics.Stopwatch]::StartNew()
                $probeProcess = Start-Process -FilePath $check -ArgumentList $flags -WorkingDirectory $folder -WindowStyle Hidden -PassThru
                if ($test -eq 'grace') {
                    if ($probeProcess.WaitForExit(500)) { throw 'The check did not wait for the previous app' }
                    [IO.File]::WriteAllText($release,'done')
                }
                if (!$probeProcess.WaitForExit(12000)) { throw "Timeout in $mode $test" }
                $expected = if ($test -in ($images + @('partial','readOnly'))) { 32 } else { 0 }
                if ($probeProcess.ExitCode -ne $expected -or ($held -and $test -ne 'grace' -and $held.HasExited) -or (Get-ProbeImages $app) -ne $before) {
                    throw "$mode $test returned $($probeProcess.ExitCode), expected $expected with unchanged images and peer"
                }
                [pscustomobject]@{ Mode=$mode; Test=$test; ExitCode=$expected; Milliseconds=$watch.ElapsedMilliseconds }
            } finally {
                if ($held) {
                    [IO.File]::WriteAllText($release,'done')
                    if (!$held.WaitForExit(5000) -or $held.ExitCode -ne 0) { throw 'Peer failed to exit normally' }
                }
            }
        }
    }
    $rows
} finally {
    $root = Get-Item -LiteralPath $work
    if ($root.Parent.FullName.TrimEnd('\') -ne $temp -or $root.Name -ne $name -or ($root.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Unexpected disposable directory'
    }
    Remove-Item -LiteralPath $root.FullName -Recurse -Force
}
