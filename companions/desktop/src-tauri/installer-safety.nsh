; Keep update, repair and uninstall from closing another running application.
; Tauri's standard passive installer can force-stop the holder it discovers.
; Replace that macro so a process racing the preflight is never told to exit.
; If Tauri changes its extension point, require the integration to be rechecked.
!ifmacrondef CheckIfAppIsRunning
  !error "Expected Tauri's CheckIfAppIsRunning macro before the OmniList hook."
!endif
!macroundef CheckIfAppIsRunning

; OPEN_EXISTING with no sharing and no truncation. Check the actual file
; under the chosen install directory, across all data homes and sessions.
; A matching filename in a different installation does not block the update.
!macro OmniListCheckBinary binary label tag
  StrCpy $R0 "${binary}"
  StrCpy $R3 0
  OmniTry_${tag}:
    System::Call 'kernel32::CreateFileW(w R0, i 0x40000000, i 0, p 0, i 3, i 0x80, p 0) p.R1 ?e'
    Pop $R2
    StrCmp $R1 -1 OmniBusy_${tag}
    System::Call 'kernel32::CloseHandle(p R1)'
    Goto OmniDone_${tag}
  OmniBusy_${tag}:
    ; A new installation or a missing optional companion has no owner.
    StrCmp $R2 2 OmniDone_${tag}
    StrCmp $R2 3 OmniDone_${tag}
    ; Let the process which handed off to the installer finish exiting.
    IntOp $R3 $R3 + 1
    IntCmp $R3 16 OmniBlocked_${tag} 0 OmniBlocked_${tag}
    Sleep 100
    Goto OmniTry_${tag}
  OmniBlocked_${tag}:
    DetailPrint "Cannot replace ${label} (Windows error $R2)."
    IfSilent OmniCancel_${tag}
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "${label} is still open or cannot be replaced.$\r$\n$\r$\nSave your work and close OmniList Desktop and its helpers, then choose Retry. If the problem continues, check write access to the install folder.$\r$\n$\r$\nWindows error $R2." /SD IDCANCEL IDRETRY OmniTry_${tag}
  OmniCancel_${tag}:
    SetErrorLevel 32
    Quit
  OmniDone_${tag}:
!macroend

!macro CheckIfAppIsRunning executablePath productName
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  !insertmacro OmniListCheckBinary "${executablePath}" "${productName}" Desktop
  !insertmacro OmniListCheckBinary "$INSTDIR\omnilist.exe" "The OmniList command-line tool" Cli
  !insertmacro OmniListCheckBinary "$INSTDIR\omnilist-f95-worker.exe" "The OmniList search helper" Search
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
!macroend


; Before an interactive maintenance page can offer to run a *previous*
; uninstaller, check the restored install path too. The older uninstaller
; may still use forced shutdown. Update mode skips that page entirely.
!define MUI_CUSTOMFUNCTION_GUIINIT OmniListBeforeMaintenance
Function OmniListBeforeMaintenance
  !insertmacro CheckIfAppIsRunning "$INSTDIR\omnilist-desktop.exe" "OmniList Desktop"
FunctionEnd
