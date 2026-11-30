$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows') {
    throw 'This script needs a fresh GitHub-hosted Windows VM.'
}
$job = Join-Path $env:RUNNER_TEMP 'omnilist-stock-verification'
New-Item -ItemType Directory $job | Out-Null
$worker = Join-Path $job 'worker.ps1'
$log = Join-Path $job 'worker.log'
$result = Join-Path $job 'status.txt'
$account = 'OmniVerify' + [guid]::NewGuid().ToString('N').Substring(0, 8)
$password = ConvertTo-SecureString ('Fixture!' + [guid]::NewGuid().ToString('N') + 'R7') -AsPlainText -Force
$user = New-LocalUser -Name $account -Password $password -Description 'Disposable stock updater verification account'
try {
    & icacls $job /grant:r "*$($user.SID.Value):(OI)(CI)M" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not scope fixture access to the disposable Windows user.' }
    foreach ($folder in @('tools', 'verification')) {
        Copy-Item -LiteralPath (Join-Path $env:GITHUB_WORKSPACE $folder) -Destination $job -Recurse
    }
    $config = @{
        workspace = $job
        scratch = $job
        python = (Get-Command python).Source
        result = $result
        log = $log
        sid = $user.SID.Value
    }
    $config | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $job 'config.json') -Encoding utf8
@'
$ErrorActionPreference = 'Stop'
$settings = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'config.json') -Raw | ConvertFrom-Json
Set-Location -LiteralPath $settings.workspace
$env:GITHUB_ACTIONS = 'true'
$env:RUNNER_OS = 'Windows'
$env:RUNNER_TEMP = $settings.scratch
try {
    if ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -ne $settings.sid) { throw 'The app test is not under the disposable account.' }
    $env:LOCALAPPDATA = [Environment]::GetFolderPath('LocalApplicationData', 'DoNotVerify')
    $env:APPDATA = [Environment]::GetFolderPath('ApplicationData', 'DoNotVerify')
    $env:USERPROFILE = [Environment]::GetFolderPath('UserProfile', 'DoNotVerify')
    if (@($env:LOCALAPPDATA, $env:APPDATA, $env:USERPROFILE) -contains $null) { throw 'Disposable profile folders were not assigned.' }
    foreach ($directory in @($env:LOCALAPPDATA, $env:APPDATA)) {
        if (!$directory.StartsWith($env:USERPROFILE + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'AppData is outside the disposable profile.' }
        New-Item -ItemType Directory -Path $directory -Force | Out-Null
    }
    $groups = whoami /groups /fo csv /nh
    if (-not ($groups -match 'S-1-16-8192')) { throw 'The disposable user did not start at medium integrity.' }
    $ErrorActionPreference = 'Continue'
    & $settings.python -u tools/stock_windows_install_over.py `
        --old verification/previous-0.4.3.exe `
        --bootstrap verification/verification-0.4.5.exe `
        --bootstrap-version 0.4.5 `
        --candidate-version 0.4.8 `
        --output receipt.json *> $settings.log
    $code = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    $code | Set-Content -LiteralPath $settings.result
} catch {
    $_ | Out-File -LiteralPath $settings.log -Append
    1 | Set-Content -LiteralPath $settings.result
}
'@ | Set-Content -LiteralPath $worker -Encoding utf8
    Start-Service seclogon
    $credential = [pscredential]::new("$env:COMPUTERNAME\$account", $password)
    $workerArgs = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $worker + '"'
    $process = Start-Process -FilePath (Get-Command powershell.exe).Source -ArgumentList $workerArgs `
        -Credential $credential -LoadUserProfile -WorkingDirectory $job -WindowStyle Hidden -PassThru
    if (!$process.WaitForExit(600000)) { throw 'The disposable Windows user did not finish verification.' }
    if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log }
    if (!(Test-Path -LiteralPath $result)) { throw 'The disposable Windows user did not report a result.' }
    if ([int](Get-Content -LiteralPath $result -Raw) -ne 0) { throw 'Stock Windows installation and update verification failed.' }
    Copy-Item -LiteralPath (Join-Path $job 'receipt.json') -Destination $env:GITHUB_WORKSPACE
} finally {
    Remove-LocalUser -Name $account
}
