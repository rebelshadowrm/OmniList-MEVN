# Accessibility driver confined to the Windows fixture's own app window.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$read = [Microsoft.Win32.SafeHandles.SafeFileHandle]::new([IntPtr][long]$env:OMNILIST_UI_READ, $true)
$write = [Microsoft.Win32.SafeHandles.SafeFileHandle]::new([IntPtr][long]$env:OMNILIST_UI_WRITE, $true)
$reader = [IO.StreamReader]::new([IO.FileStream]::new($read, [IO.FileAccess]::Read))
$writer = [IO.StreamWriter]::new([IO.FileStream]::new($write, [IO.FileAccess]::Write), [Text.UTF8Encoding]::new($false))
$writer.AutoFlush = $true
$window = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr][long]$env:OMNILIST_UI_WINDOW)
$expected = if ($env:OMNILIST_UI_TITLE) { $env:OMNILIST_UI_TITLE } else { 'OmniList Desktop - This PC' }
if ($expected -notin @('OmniList Desktop - This PC','OmniList Desktop - Hosted') -or
    $window.Current.ProcessId -ne [int]$env:OMNILIST_UI_PID -or $window.Current.Name -ne $expected) { throw 'Unexpected app window.' }

function Get-FixtureControls {
  return $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
}
function Invoke-FixtureControl($request) {
  $controls = @(Get-FixtureControls)
  if ($request.op -eq 'list') {
    $items = foreach ($element in $controls) {
      $current = $element.Current
      if ($current.IsPassword) { continue }
      if (!$current.ControlType) { continue }
      $type = $current.ControlType.ProgrammaticName.Split('.')[1]
      if ($type -notin @('Pane', 'Document', 'Group', 'Window')) {
        @{type=$type; name=$current.Name; enabled=$current.IsEnabled}
      }
    }
    return @{items=@($items)}
  }
  $found = @($controls | Where-Object {
    ([string]$_.Current.Name).Trim() -ceq $request.name -and
    ($request.op -notin @("set", "value") -or $_.Current.ControlType.ProgrammaticName -in @("ControlType.Edit","ControlType.Spinner")) -and
    (!$request.type -or $_.Current.ControlType.ProgrammaticName -ceq ('ControlType.'+$request.type))
  })
  if ($found.Count -ne 1) {
    if ($found.Count -gt 1 -and $request.op -eq 'set') {
      $found = @($found | Where-Object { $_.Current.ControlType.ProgrammaticName -eq 'ControlType.Spinner' })
    }
    if ($found.Count -ne 1) { return @{error=if ($found.Count) {'not unique'} else {'control missing'}} }
  }
  $node = $found[0]
  if ($node.Current.IsPassword -or !$node.Current.IsEnabled) { return @{error='inactive'} }
  switch ($request.op) {
    'invoke' {
      try {
        $node.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
      } catch {
        $toggle = $node.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
        if ($toggle.Current.ExpandCollapseState -eq 'Expanded') { $toggle.Collapse() } else { $toggle.Expand() }
      }
    }
    'toggle' {
      $node.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern).Toggle()
    }
    'value' {
      return @{value=$node.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value}
    }
    'set' {
      try { $node.SetFocus() } catch {}
      try {
        $node.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue([string]$request.value)
      } catch {
        $node.GetCurrentPattern([System.Windows.Automation.RangeValuePattern]::Pattern).SetValue([double]$request.value)
      }
    }
    'select' {
      $box = $node.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
      $box.Expand()
      Start-Sleep -Milliseconds 150
      $options = @(Get-FixtureControls | Where-Object {
        $_.Current.Name -ceq $request.value -and $_.Current.ControlType.ProgrammaticName -eq 'ControlType.ListItem'
      })
      if ($options.Count -ne 1) { return @{error='option unavailable'} }
      $options[0].GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select()
      try { $box.Collapse() } catch {}
    }
    default { return @{error='unsupported operation'} }
  }
  return @{ok=$true}
}

try {
  while ($null -ne ($line = $reader.ReadLine())) {
    if ($line -eq 'quit') { break }
    try {
      $request = $line | ConvertFrom-Json
      $response = Invoke-FixtureControl $request
    } catch {
      $response = @{error=$_.Exception.GetType().Name}
    }
    $writer.WriteLine(($response | ConvertTo-Json -Depth 6 -Compress))
  }
} finally {
  $reader.Dispose()
  $writer.Dispose()
}
