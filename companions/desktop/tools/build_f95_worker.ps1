$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$work = Join-Path $repo 'artifacts/f95-desktop-build'
$python = Join-Path $work 'venv/Scripts/python.exe'
if (!(Test-Path -LiteralPath $python)) {
    & python -m venv (Join-Path $work 'venv') | Out-Host
    if ($LASTEXITCODE -ne 0) { throw 'Could not create the F95 connector build environment.' }
}
& $python -m pip --disable-pip-version-check install -q pyinstaller==6.19.0 playwright==1.65.3 zstandard==0.25.0 wordninja==2.0.0 | Out-Host
if ($LASTEXITCODE -ne 0) { throw 'Could not install the F95 connector build dependencies.' }
$dist = Join-Path $work 'dist'
& $python -m PyInstaller --noconfirm --onefile --name omnilist-f95-worker --distpath $dist `
    --add-data "$(Join-Path $work 'venv/Lib/site-packages/wordninja/wordninja_words.txt.gz');wordninja" `
    --add-data "$(Join-Path $PSScriptRoot 'wordninja-LICENSE.txt');wordninja" `
    --add-data "$(Join-Path $PSScriptRoot 'f95_web');f95_web" `
    --specpath $work --workpath (Join-Path $work 'work') (Join-Path $PSScriptRoot 'f95_desktop_worker.py') | Out-Host
if ($LASTEXITCODE -ne 0) { throw 'Could not package the F95 connector.' }
(Get-Item -LiteralPath (Join-Path $dist 'omnilist-f95-worker.exe')).FullName
