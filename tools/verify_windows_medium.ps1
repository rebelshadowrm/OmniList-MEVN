$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows') {
    throw 'This script needs a fresh GitHub-hosted Windows VM.'
}
$job = Join-Path $env:RUNNER_TEMP 'omnilist-stock-verification'
New-Item -ItemType Directory $job | Out-Null
$worker = Join-Path $job 'worker.ps1'
$log = Join-Path $job 'worker.log'
$result = Join-Path $job 'status.txt'
$config = @{
    workspace = $env:GITHUB_WORKSPACE
    scratch = $env:RUNNER_TEMP
    python = (Get-Command python).Source
    result = $result
    log = $log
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
    $groups = whoami /groups /fo csv /nh
    if (-not ($groups -match 'S-1-16-8192')) { throw 'The disposable user did not start at medium integrity.' }
    & $settings.python -u tools/stock_windows_install_over.py `
        --old verification/previous-0.4.3.exe `
        --bootstrap verification/verification-0.4.5.exe `
        --bootstrap-version 0.4.5 `
        --candidate-version 0.4.8 `
        --output receipt.json *> $settings.log
    $LASTEXITCODE | Set-Content -LiteralPath $settings.result
} catch {
    $_ | Out-File -LiteralPath $settings.log -Append
    1 | Set-Content -LiteralPath $settings.result
}
'@ | Set-Content -LiteralPath $worker -Encoding utf8
$action = New-ScheduledTaskAction -Execute (Get-Command powershell.exe).Source -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$worker`""
$account = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive -RunLevel Limited
$task = 'OmniListDesktopVerification-' + [guid]::NewGuid().ToString('N')
Register-ScheduledTask -TaskName $task -Action $action -Principal $principal | Out-Null
try {
    Start-ScheduledTask -TaskName $task
    $deadline = (Get-Date).AddMinutes(10)
    while (!(Test-Path -LiteralPath $result) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 2 }
    if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log }
    if (!(Test-Path -LiteralPath $result)) { throw 'The medium-integrity verification task did not return a result.' }
    if ([int](Get-Content -LiteralPath $result -Raw) -ne 0) { throw 'Stock Windows installation and update verification failed.' }
} finally {
    Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $task -Confirm:$false
}
