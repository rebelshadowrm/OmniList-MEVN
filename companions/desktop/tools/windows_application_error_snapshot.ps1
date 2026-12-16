param(
    [Parameter(Mandatory = $true)][string]$Scope
)

$ErrorActionPreference = 'Stop'
$scopeFile = (Resolve-Path -LiteralPath $Scope).Path
$config = Get-Content -LiteralPath $scopeFile -Raw -Encoding UTF8 | ConvertFrom-Json
$roots = @($config.roots | ForEach-Object { $_.TrimEnd([char]92) + '\' })
$exclusions = @($config.exclusions | ForEach-Object { $_.TrimEnd([char]92) + '\' })
$limit = 2000
$seen = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
$read = 0
$inScope = 0
try {
    Get-WinEvent -FilterHashtable @{LogName = 'Application'; ProviderName = 'Application Error'; Id = 1000} -MaxEvents $limit |
        ForEach-Object {
            $read++
            $data = ([xml]$_.ToXml()).Event.EventData.Data
            $app = $data | Where-Object Name -eq 'AppPath' | Select-Object -First 1 -ExpandProperty '#text' -ErrorAction Ignore
            if ($app -cmatch '^[A-Za-z]:\\' -and $app.EndsWith('.exe', [StringComparison]::OrdinalIgnoreCase) -and $app.Length -le 1024) {
                $isWithin = $roots | Where-Object { $app.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) }
                $isExcluded = $exclusions | Where-Object { $app.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) }
                if ($isWithin -and !$isExcluded) {
                    $inScope++
                    [void]$seen.Add($app)
                }
            }
        }
} catch {
    if ($_.FullyQualifiedErrorId -notlike 'NoMatchingEventsFound,*') { throw }
}
[pscustomobject]@{
    provider = 'Application Error'
    eventId = 1000
    eventLimit = $limit
    eventsRead = $read
    inScopeEvents = $inScope
    scopeSha256 = (Get-FileHash -LiteralPath $scopeFile -Algorithm SHA256).Hash.ToLowerInvariant()
    appPaths = @($seen | Sort-Object)
} | ConvertTo-Json -Depth 3
