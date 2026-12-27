# electron-builder 会自动带上这个文件（文件名不能改）。
# 安装和卸载用自己画的窗口，画面和流程都在 window.nsh；这里只负责接到 electron-builder 的模板上。
# 模板原来的页面仍然保留在后面：自绘窗口用不了时（GDI+ 起不来）会自动退回系统样式的安装向导。

!include "LogicLib.nsh"
!include "nsDialogs.nsh"
!include "WinMessages.nsh"
!include "FileFunc.nsh"

!ifdef BUILD_UNINSTALLER
  !define MUI_CUSTOMFUNCTION_UNGUIINIT un.uiInit
!else
  !define MUI_CUSTOMFUNCTION_GUIINIT uiInit
!endif

!macro customHeader
  !include "window.nsh"
!macroend

!macro customWelcomePage
  Page custom uiPage
!macroend

!macro customUnWelcomePage
  UninstPage custom un.uiPage
  !insertmacro MUI_UNPAGE_WELCOME
!macroend

# 模板会把整个安装包在 AppData 里留一份（约 150 MB），只有自动更新用得到。Snowfall 没有自动更新，装完就删掉，
# 否则卸载后还会一直占着磁盘。
!macro customInstall
  ${if} $installMode == "all"
    SetShellVarContext current
  ${endif}
  Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
  ${GetParent} "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}" $0
  RMDir $0
  ${if} $installMode == "all"
    SetShellVarContext all
  ${endif}
!macroend

# 链接的打开方式指向本次卸载的程序时才删除：用户可能已经改用其他软件，或在别处另装了一份
!macro dropScheme NAME
  ReadRegStr $0 HKCU "Software\Classes\${NAME}\shell\open\command" ""
  StrLen $1 '"$INSTDIR\${APP_EXECUTABLE_FILENAME}"'
  StrCpy $0 $0 $1
  ${if} $0 == '"$INSTDIR\${APP_EXECUTABLE_FILENAME}"'
    DeleteRegKey HKCU "Software\Classes\${NAME}"
  ${endIf}
!macroend

# 卸载时清理 Snowfall 自己登记的开机启动项和链接，否则系统里会留下打不开的条目。
# 升级时旧版本的卸载程序也会运行（带 --updated），那时要保留用户的设置。
!macro customUnInstall
  ${ifNot} ${isUpdated}
    Push $0
    Push $1
    # 启动项的名字就是 appId
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${APP_ID}"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${APP_ID}"
    !insertmacro dropScheme magnet
    !insertmacro dropScheme snowfall
    Pop $1
    Pop $0
  ${endIf}
!macroend
