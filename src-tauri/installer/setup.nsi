; Axiom2 Windows x64. Tauri supplies the manifest, WebView2 section and shell helpers.
; Interactive: run the temporary UI without elevation. /S: install the payload only.
Target {{installer_target}}
Unicode true
ManifestDPIAwareness PerMonitorV2
RequestExecutionLevel user
AllowSkipFiles off
!if "{{compression}}" == "none"
  SetCompress off
!else
  SetCompressor /SOLID {{compression}}
!endif
{{#each additional_plugins_paths}}
!addplugindir "{{this}}"
{{/each}}
!addplugindir "${ADDITIONALPLUGINSPATH}"
!include MUI2.nsh
!include FileFunc.nsh
!include x64.nsh
!include Win\COM.nsh
!include Win\Propkey.nsh

!define PRODUCTNAME "{{product_name}}"
!define VERSION "{{version}}"
!define BUNDLEID "{{bundle_id}}"
!define UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${PRODUCTNAME}"
!define APP "{{main_binary_name}}.exe"
!define INSTALLWEBVIEW2MODE "{{install_webview2_mode}}"
!define WEBVIEW2INSTALLERARGS "{{webview2_installer_args}}"
!define WEBVIEW2BOOTSTRAPPERPATH "{{webview2_bootstrapper_path}}"
!define WEBVIEW2INSTALLERPATH "{{webview2_installer_path}}"
!define MINIMUMWEBVIEW2VERSION "{{minimum_webview2_version}}"
!include shell.nsh

Name "${PRODUCTNAME}"
OutFile "{{out_file}}"
VIProductVersion "{{version_with_build}}"
VIAddVersionKey ProductName "${PRODUCTNAME}"
VIAddVersionKey FileDescription "Установка ${PRODUCTNAME}"
VIAddVersionKey FileVersion "${VERSION}"
VIAddVersionKey ProductVersion "${VERSION}"
VIAddVersionKey LegalCopyright "{{copyright}}"
BrandingText "${PRODUCTNAME}   /   ${VERSION}"
!define MUI_ICON "{{installer_icon}}"
!define MUI_UNICON "{{uninstaller_icon}}"
!define MUI_UNCONFIRMPAGE_TEXT_TOP "Будут удалены приложение, встроенный Pi и ярлыки. Проекты, настройки, ключи и история сессий Pi останутся на компьютере."
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "Russian"
{{#each language_files}}
!include "{{this}}"
{{/each}}

Var Wizard
Var Scope
Var Args
Var UpdateMode
Var ExistingVersion
Var ClientOnly

!macro Fail code
  SetErrorLevel ${code}
  Abort
!macroend

; Never force-close a running agent, even for an unattended repair.
!macro CheckUnlocked file
  ${If} ${FileExists} "${file}"
    Push "${file}"
    System::Call 'kernel32::CreateFileW(ws, i 0x40000000, i 1, p 0, i 3, i 0, p 0) p.r0'
    ${If} $0 P= -1
      MessageBox MB_ICONEXCLAMATION|MB_OK "Закройте Axiom2 и встроенный Pi и повторите попытку." /SD IDOK
      !insertmacro Fail 13
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p r0)'
  ${EndIf}
!macroend

; NSIS GetFullPathName returns an empty string for a directory that doesn't exist.
; The Win32 API normalizes a path without requiring the last component to exist.
Function ValidateMachinePath
  ${If} $INSTDIR == ""
    StrCpy $INSTDIR "$PROGRAMFILES64\${PRODUCTNAME}"
  ${EndIf}
  StrCpy $3 $INSTDIR
  System::Call 'kernel32::GetFullPathNameW(w r3, i ${NSIS_MAX_STRLEN}, w .r2, p 0) i.r1'
  ${If} $1 = 0
  ${OrIf} $1 >= ${NSIS_MAX_STRLEN}
    !insertmacro Fail 19
  ${EndIf}
  StrCpy $INSTDIR $2
  StrLen $1 "$PROGRAMFILES64\"
  StrCpy $2 $INSTDIR $1
  ${If} $2 != "$PROGRAMFILES64\"
    !insertmacro Fail 19
  ${EndIf}
  ; Re-check existing ancestors after UAC: a junction must not redirect a shared install.
  StrCpy $3 $INSTDIR
  ${DoWhile} $3 != "$PROGRAMFILES64"
    System::Call 'kernel32::GetFileAttributesW(w r3) i.r2'
    ${If} $2 != -1
      IntOp $2 $2 & 0x400 ; FILE_ATTRIBUTE_REPARSE_POINT
      ${If} $2 != 0
        !insertmacro Fail 19
      ${EndIf}
    ${EndIf}
    ${GetParent} $3 $3
    ${If} $3 == ""
      !insertmacro Fail 19
    ${EndIf}
  ${Loop}
FunctionEnd

; Do not trust a stale preview: re-check the selected hive, location and version in
; the writer, including after UAC. Do not mix the two shortcut/registry scopes.
Function ValidateTarget
  ${GetParameters} $Args
  ${GetOptions} $Args "/AllUsers" $0
  ${IfNot} ${Errors}
    Call ValidateMachinePath
    UserInfo::GetAccountType
    Pop $0
    ${If} $0 != "Admin"
      !insertmacro Fail 14
    ${EndIf}
    StrCpy $Scope "AllUsers"
    SetShellVarContext all
    ReadRegStr $0 HKCU "${UNINSTKEY}" "UninstallString"
  ${Else}
    StrCpy $Scope "CurrentUser"
    SetShellVarContext current
    ReadRegStr $0 HKLM "${UNINSTKEY}" "UninstallString"
    ${If} $INSTDIR == ""
      StrCpy $INSTDIR "$LOCALAPPDATA\${PRODUCTNAME}"
    ${EndIf}
  ${EndIf}
  ${If} $0 != ""
    !insertmacro Fail 11
  ${EndIf}
  ${GetRoot} $INSTDIR $0
  StrLen $1 $INSTDIR
  ${If} $0 == ""
  ${OrIf} $INSTDIR == "$0\"
  ${OrIf} $1 > 180
    !insertmacro Fail 10
  ${EndIf}
  ReadRegStr $0 SHCTX "${UNINSTKEY}" "UninstallString"
  ${GetOptions} $Args "/Repair" $1
  ${IfNot} ${Errors}
    ReadRegStr $1 SHCTX "${UNINSTKEY}" "MainBinaryName"
    ReadRegStr $2 SHCTX "${UNINSTKEY}" "Publisher"
    ${If} $0 != '"$INSTDIR\uninstall.exe"'
    ${OrIf} $1 != "${APP}"
    ${OrIf} $2 != "{{manufacturer}}"
      !insertmacro Fail 11
    ${EndIf}
    ReadRegStr $ExistingVersion SHCTX "${UNINSTKEY}" "DisplayVersion"
    nsis_tauri_utils::SemverCompare "${VERSION}" $ExistingVersion
    Pop $0
    ${If} $0 != 0
    ${AndIf} $0 != 1
      !insertmacro Fail 12
    ${EndIf}
    !insertmacro CheckUnlocked "$INSTDIR\${APP}"
    !insertmacro CheckUnlocked "$INSTDIR\axiom-link.exe"
    !insertmacro CheckUnlocked "$INSTDIR\cli-proxy-api.exe"
    !insertmacro CheckUnlocked "$INSTDIR\pi\pi.exe"
  ${Else}
    ${If} $0 != ""
      !insertmacro Fail 11
    ${EndIf}
    FindFirst $0 $1 "$INSTDIR\*"
    ${DoWhile} $1 != ""
      ${If} $1 != "."
      ${AndIf} $1 != ".."
        FindClose $0
        !insertmacro Fail 10
      ${EndIf}
      FindNext $0 $1
    ${Loop}
    FindClose $0
  ${EndIf}
  ClearErrors
FunctionEnd

Function .onInit
  SetRegView 64
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP|MB_OK "Требуется 64-разрядная Windows." /SD IDOK
    !insertmacro Fail 15
  ${EndIf}
  ${If} ${Silent}
    ; Serialise writers without holding the lock while the wizard is open.
    System::Call 'kernel32::CreateMutexW(p0, i0, w "Local\${BUNDLEID}.install") p.r0 ?e'
    Pop $1
    ${If} $1 = 183
    ${OrIf} $0 P= 0
      !insertmacro Fail 16
    ${EndIf}
    Call ValidateTarget
  ${Else}
    StrCpy $Wizard 1
    SetSilent silent
    ReadRegStr $0 HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
    ${If} $0 == ""
      ReadRegStr $0 HKCU "SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
    ${EndIf}
    ${If} $0 == ""
      MessageBox MB_OKCANCEL|MB_ICONINFORMATION "Для мастера и Axiom2 нужен Microsoft Edge WebView2. Скачать и установить его сейчас?" IDOK +2
      Quit
    ${EndIf}
  ${EndIf}
  StrCpy $UpdateMode 0
FunctionEnd

!include webview2.nsh

Section Install
  ${If} $Wizard == 1
    InitPluginsDir
    SetOutPath "$PLUGINSDIR"
    File /oname=Axiom2-wizard.exe "{{main_binary_path}}"
    ; Only forward our literal switch, never arbitrary arguments into ExecWait.
    ${GetParameters} $Args
    ${If} $Args == "/Maintenance"
      StrCpy $Args " --maintenance"
    ${Else}
      StrCpy $Args ""
    ${EndIf}
    ExecWait '"$PLUGINSDIR\Axiom2-wizard.exe" --setup "$EXEPATH" {{estimated_size}}$Args' $0
    ${If} ${Errors}
    ${OrIf} $0 != 0
      MessageBox MB_ICONSTOP|MB_OK "Не удалось запустить мастер Axiom2. Проверьте установку Microsoft Edge WebView2."
      !insertmacro Fail 17
    ${EndIf}
    ; Quit inside a section reports NSIS error 2 even if the UI succeeded.
    SetErrorLevel 0
    Return
  ${EndIf}
  ; Unattended repairs preserve a client-only install unless explicitly overridden.
  ReadRegStr $ClientOnly SHCTX "${UNINSTKEY}" "ClientOnly"
  ${If} $ClientOnly != 1
    StrCpy $ClientOnly 0
  ${EndIf}
  ${GetOptions} $Args "/ClientOnly" $0
  ${IfNot} ${Errors}
    StrCpy $ClientOnly 1
  ${EndIf}
  ${GetOptions} $Args "/WithPi" $0
  ${IfNot} ${Errors}
    StrCpy $ClientOnly 0
  ${EndIf}
  ClearErrors
  SetOutPath "$INSTDIR"
  File "{{main_binary_path}}"
  {{#each resources_dirs}}
    StrCpy $0 "{{this}}\" 3
    ${If} $ClientOnly != 1
    ${OrIf} $0 != "pi\"
      CreateDirectory "$INSTDIR\\{{this}}"
    ${EndIf}
  {{/each}}
  {{#each resources}}
    StrCpy $0 "{{this.[1]}}" 3
    ${If} $ClientOnly == 1
    ${AndIf} $0 == "pi\"
      ${If} ${FileExists} "$INSTDIR\\{{this.[1]}}"
        Delete "$INSTDIR\\{{this.[1]}}"
      ${EndIf}
    ${Else}
      File /a "/oname={{this.[1]}}" "{{no-escape @key}}"
    ${EndIf}
  {{/each}}
  WriteUninstaller "$INSTDIR\uninstall.exe"
  ${If} ${Errors}
    !insertmacro Fail 20
  ${EndIf}

  ; InstallLocation in the Windows uninstall key is the only location we use.
  ClearErrors
  WriteRegStr SHCTX "${UNINSTKEY}" "$Scope" "1"
  WriteRegStr SHCTX "${UNINSTKEY}" "ClientOnly" "$ClientOnly"
  WriteRegStr SHCTX "${UNINSTKEY}" "MainBinaryName" "${APP}"
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayName" "${PRODUCTNAME}"
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr SHCTX "${UNINSTKEY}" "Publisher" "{{manufacturer}}"
  WriteRegStr SHCTX "${UNINSTKEY}" "DisplayIcon" '"$INSTDIR\${APP}"'
  WriteRegStr SHCTX "${UNINSTKEY}" "InstallLocation" '"$INSTDIR"'
  WriteRegStr SHCTX "${UNINSTKEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegDWORD SHCTX "${UNINSTKEY}" "EstimatedSize" {{estimated_size}}
  WriteRegDWORD SHCTX "${UNINSTKEY}" "NoModify" 1
  WriteRegDWORD SHCTX "${UNINSTKEY}" "NoRepair" 1
  ${If} ${Errors}
    !insertmacro Fail 18
  ${EndIf}
  ${IfNot} ${FileExists} "$SMPROGRAMS\${PRODUCTNAME}.lnk"
    ClearErrors
    CreateShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${APP}"
    ${If} ${Errors}
      !insertmacro Fail 21
    ${EndIf}
    !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\${PRODUCTNAME}.lnk"
  ${EndIf}
  ${GetOptions} $Args "/Desktop" $0
  ${IfNot} ${Errors}
  ${AndIfNot} ${FileExists} "$DESKTOP\${PRODUCTNAME}.lnk"
    ClearErrors
    CreateShortcut "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${APP}"
    ${If} ${Errors}
      !insertmacro Fail 21
    ${EndIf}
    !insertmacro SetLnkAppUserModelId "$DESKTOP\${PRODUCTNAME}.lnk"
  ${EndIf}
SectionEnd

Function .onInstFailed
  ${If} $Wizard == 1
    MessageBox MB_ICONSTOP|MB_OK "Не удалось подготовить мастер. Проверьте подключение и Microsoft Edge WebView2."
  ${EndIf}
FunctionEnd

Function un.onInit
  SetRegView 64
  ReadRegStr $0 HKLM "${UNINSTKEY}" "UninstallString"
  ${If} $0 == '"$INSTDIR\uninstall.exe"'
    UserInfo::GetAccountType
    Pop $0
    ${If} $0 != "Admin"
      StrCpy $0 ""
      ${If} ${Silent}
        StrCpy $0 "/S"
      ${EndIf}
      ExecShellWait "runas" "$INSTDIR\uninstall.exe" "$0"
      Quit
    ${EndIf}
    SetShellVarContext all
  ${Else}
    ReadRegStr $0 HKCU "${UNINSTKEY}" "UninstallString"
    ${If} $0 != '"$INSTDIR\uninstall.exe"'
      MessageBox MB_ICONSTOP|MB_OK "Эта копия Axiom2 не зарегистрирована по указанному пути." /SD IDOK
      !insertmacro Fail 11
    ${EndIf}
    SetShellVarContext current
  ${EndIf}
FunctionEnd

!macro RemoveShortcut folder
  !insertmacro IsShortcutTarget "${folder}\${PRODUCTNAME}.lnk" "$INSTDIR\${APP}"
  Pop $0
  ${If} $0 == 1
    !insertmacro UnpinShortcut "${folder}\${PRODUCTNAME}.lnk"
    Delete "${folder}\${PRODUCTNAME}.lnk"
  ${EndIf}
!macroend

Section Uninstall
  !insertmacro CheckUnlocked "$INSTDIR\${APP}"
  !insertmacro CheckUnlocked "$INSTDIR\axiom-link.exe"
  !insertmacro CheckUnlocked "$INSTDIR\cli-proxy-api.exe"
  !insertmacro CheckUnlocked "$INSTDIR\pi\pi.exe"
  !insertmacro RemoveShortcut "$SMPROGRAMS"
  !insertmacro RemoveShortcut "$DESKTOP"
  ; Only files listed in this package. Never recursively delete a selected directory.
  Delete "$INSTDIR\${APP}"
  {{#each resources}}
    Delete "$INSTDIR\\{{this.[1]}}"
  {{/each}}
  {{#each resources_ancestors}}
    RMDir "$INSTDIR\\{{this}}"
  {{/each}}
  DeleteRegKey SHCTX "${UNINSTKEY}"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
