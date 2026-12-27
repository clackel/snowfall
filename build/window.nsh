# Snowfall 的安装窗口和卸载窗口。
#
# 做法：窗口里只有这个进程在画画面，真正的安装由它另起的一个静默进程（同一个 exe，带 /S）完成。
# 因为 NSIS 的安装过程会占住脚本，同一个进程里没法一边装一边播动画。
#
# 画面：整张图用 GDI+ 画进内存位图，再贴到最上层的图片控件上。下面压着真正的系统按钮，
# 图片控件不接收鼠标，点击、Tab、空格、回车、读屏软件都落在这些按钮上，只是看不到它们原来的样子。
#
# 坐标单位是百分之一像素（按 96 DPI），$uiDpi 负责换算，所以高分屏上也是清晰的。
# 小数参数（线宽、角度）直接写成 IEEE 浮点数的十六进制，System 插件不能传浮点数。

ManifestDPIAware true

!ifdef BUILD_UNINSTALLER
  !define UI "un."
  !define UI_VERB "卸载"
!else
  !define UI ""
  !define UI_VERB "安装"
!endif

# 颜色：前四个是 GDI+ 的 ARGB，后三个是 GDI 的 BGR
!define UI_BLUE 0xFF1F6FE0
!define UI_HOVER 0xFF3B81E6
!define UI_LINE 0xFF5B97EC
!define UI_EMPTY 0xFF4A8BEA
!define UI_TEXT 0xFFFFFF
!define UI_PALE 0xFCE9DC
!define UI_INK 0xCF631A

Var uiReady
Var uiDpi
Var uiW
Var uiH
Var uiDC
Var uiBmp
Var uiMatrix
Var uiG
Var uiCalm

Var uiFont
Var uiFontTitle
Var uiFontName
Var uiFontBig

Var uiPenFull
Var uiPenEmpty
Var uiPenIcon
Var uiPenDim
Var uiPenLine
Var uiPenRing

Var uiPage
Var uiPic
Var uiDrag
Var uiMin
Var uiClose
Var uiGo
Var uiAlt

Var uiStage      # ready 安装前，run 进行中，done 完成，note 需要用户处理的提示
Var uiNext       # note 里主按钮要做的事：start 开始，back 回到安装前，quit 退出
Var uiTitle
Var uiLine1
Var uiLine2
Var uiGoText
Var uiAltText
Var uiGoX
Var uiGoY
Var uiGoW
Var uiGoH
Var uiAltX
Var uiAltW
Var uiPad        # 图案上方的留白，切换阶段时滑过去
Var uiPadTo
Var uiHover
Var uiFocus
Var uiKeys
Var uiSeen       # 上一帧的内容，没变就不重画

Var uiWorker
Var uiExit
Var uiBegan
Var uiLooked
Var uiTotal
Var uiAt         # 画面上的进度，0–10000
Var uiAim        # 实际进度

!ifndef BUILD_UNINSTALLER
  Var uiFontLink
  Var uiPenBox
  Var uiPenTick
  Var uiMove
  Var uiDesk
  Var uiAll
  Var uiDeskOn
  Var uiAllOn
  Var uiPath
  Var uiPathX
  Var uiMoveX
  Var uiDeskX
  Var uiDeskW
  Var uiAllX
  Var uiAllW
!endif

# ---------- 单实例 ----------
# 模板只允许同时开一个安装程序，而真正干活的静默进程就是第二个，所以给它放行
!ifndef BUILD_UNINSTALLER
  !macroundef ALLOW_ONLY_ONE_INSTALLER_INSTANCE
  !macro ALLOW_ONLY_ONE_INSTALLER_INSTANCE
    ${GetParameters} $0
    ClearErrors
    ${GetOptions} $0 "--ui-worker" $1
    ${if} ${Errors}
      BringToFront
      System::Call 'kernel32::CreateMutex(p 0, i 1, t "${APP_GUID}")p.r1 ?e'
      Pop $0
      ${if} $0 = 183
        StrLen $0 "$(^SetupCaption)"
        IntOp $0 $0 + 1
        StrCpy $1 0
        ${do}
          FindWindow $1 "#32770" "" "" $1
          ${if} $1 = 0
            ${break}
          ${endif}
          System::Call 'user32::GetWindowText(p r1, t .r2, i r0)'
          ${if} $2 == "$(^SetupCaption)"
            SendMessage $1 0x112 0xF120 0 /TIMEOUT=2000
            System::Call 'user32::SetForegroundWindow(p r1)'
            ${break}
          ${endif}
        ${loop}
        Abort
      ${endif}
    ${endif}
    ClearErrors
  !macroend
!endif

# ---------- 小工具 ----------
!macro uiPx OUT IN
  IntOp ${OUT} ${IN} * $uiDpi
  IntOp ${OUT} ${OUT} + 4800
  IntOp ${OUT} ${OUT} / 9600
!macroend
!define uiPx "!insertmacro uiPx"

!macro uiPen OUT COLOR WIDTH
  System::Call 'gdiplus::GdipCreatePen1(i ${COLOR}, i ${WIDTH}, i 0, *p .s)'
  Pop ${OUT}
  System::Call 'gdiplus::GdipSetPenLineCap197819(p ${OUT}, i 2, i 2, i 0)'
  System::Call 'gdiplus::GdipSetPenLineJoin(p ${OUT}, i 2)'
!macroend
!define uiPen "!insertmacro uiPen"

!macro uiMakeFont OUT SIZE WEIGHT UNDERLINE FACE
  ${uiPx} $0 ${SIZE}
  IntOp $0 0 - $0                 # 负数表示按字的高度，不含行距
  System::Call 'gdi32::CreateFontW(i r0, i 0, i 0, i 0, i ${WEIGHT}, i 0, i ${UNDERLINE}, i 0, i 1, i 0, i 0, i 5, i 0, w "${FACE}")p.s'
  Pop ${OUT}
!macroend
!define uiMakeFont "!insertmacro uiMakeFont"

# 文字宽度：$R0 文字，$R1 字体，结果放进 $R2（百分之一像素）
Function ${UI}uiMeasure
  System::Call 'gdi32::SelectObject(p $uiDC, p R1)p.R3'
  StrLen $R4 $R0
  System::Call 'gdi32::GetTextExtentPoint32W(p $uiDC, w R0, i R4, @ R5)'
  System::Call '*$R5(i .R2)'
  System::Call 'gdi32::SelectObject(p $uiDC, p R3)'
  IntOp $R2 $R2 * 9600
  IntOp $R2 $R2 / $uiDpi
FunctionEnd
!macro uiMeasure OUT TEXT FONT
  StrCpy $R0 `${TEXT}`
  StrCpy $R1 ${FONT}
  Call ${UI}uiMeasure
  StrCpy ${OUT} $R2
!macroend
!define uiMeasure "!insertmacro uiMeasure"

# 写一行字：$R3 是对齐方式（0 左，6 中），$R4 $R5 是横坐标和竖直方向的中线
Function ${UI}uiText
  ${uiPx} $R4 $R4
  ${uiPx} $R5 $R5
  System::Call 'gdi32::SelectObject(p $uiDC, p R1)p.R6'
  System::Call 'gdi32::SetTextColor(p $uiDC, i R2)'
  System::Call 'gdi32::SetTextAlign(p $uiDC, i R3)'
  StrLen $R7 $R0
  System::Call 'gdi32::GetTextExtentPoint32W(p $uiDC, w R0, i R7, @ R8)'
  System::Call '*$R8(i, i .R9)'
  IntOp $R9 $R9 / 2
  IntOp $R5 $R5 - $R9
  System::Call 'gdi32::TextOutW(p $uiDC, i R4, i R5, w R0, i R7)'
  System::Call 'gdi32::SelectObject(p $uiDC, p R6)'
FunctionEnd
!macro uiText TEXT FONT COLOR ALIGN X Y
  StrCpy $R0 `${TEXT}`
  StrCpy $R1 ${FONT}
  StrCpy $R2 ${COLOR}
  StrCpy $R3 ${ALIGN}
  StrCpy $R4 ${X}
  StrCpy $R5 ${Y}
  Call ${UI}uiText
!macroend
!define uiText "!insertmacro uiText"

# 圆角矩形：$R4 圆角直径，$R5 填充色（0 不填），$R6 画笔（0 不描边）
Function ${UI}uiBox
  System::Call 'gdiplus::GdipCreatePath(i 0, *p .R7)'
  IntOp $R8 $R0 + $R2
  IntOp $R8 $R8 - $R4
  IntOp $R9 $R1 + $R3
  IntOp $R9 $R9 - $R4
  System::Call 'gdiplus::GdipAddPathArcI(p R7, i R0, i R1, i R4, i R4, i 0x43340000, i 0x42B40000)'
  System::Call 'gdiplus::GdipAddPathArcI(p R7, i R8, i R1, i R4, i R4, i 0x43870000, i 0x42B40000)'
  System::Call 'gdiplus::GdipAddPathArcI(p R7, i R8, i R9, i R4, i R4, i 0, i 0x42B40000)'
  System::Call 'gdiplus::GdipAddPathArcI(p R7, i R0, i R9, i R4, i R4, i 0x42B40000, i 0x42B40000)'
  System::Call 'gdiplus::GdipClosePathFigure(p R7)'
  ${if} $R5 != 0
    System::Call 'gdiplus::GdipCreateSolidFill(i R5, *p .R8)'
    System::Call 'gdiplus::GdipFillPath(p $uiG, p R8, p R7)'
    System::Call 'gdiplus::GdipDeleteBrush(p R8)'
  ${endif}
  ${if} $R6 != 0
    System::Call 'gdiplus::GdipDrawPath(p $uiG, p R6, p R7)'
  ${endif}
  System::Call 'gdiplus::GdipDeletePath(p R7)'
FunctionEnd
!macro uiBox X Y W H D FILL PEN
  StrCpy $R0 ${X}
  StrCpy $R1 ${Y}
  StrCpy $R2 ${W}
  StrCpy $R3 ${H}
  StrCpy $R4 ${D}
  StrCpy $R5 ${FILL}
  StrCpy $R6 ${PEN}
  Call ${UI}uiBox
!macroend
!define uiBox "!insertmacro uiBox"

# 键盘选中时的外框
!macro uiRing X Y W H D
  IntOp $R0 ${X} - 400
  IntOp $R1 ${Y} - 400
  IntOp $R2 ${W} + 800
  IntOp $R3 ${H} + 800
  IntOp $R4 ${D} + 600
  StrCpy $R5 0
  StrCpy $R6 $uiPenRing
  Call ${UI}uiBox
!macroend
!define uiRing "!insertmacro uiRing"

# ---------- 图案 ----------
# 雪点：$R0 $R1 圆心，$R2 半径，单位是图标坐标（112 见方）的百分之一；$R3 颜色
Function ${UI}uiDot
  IntOp $R0 $R0 - $R2
  IntOp $R0 $R0 * 1375
  IntOp $R0 $R0 / 1000
  IntOp $R0 $R0 + 16300
  IntOp $R1 $R1 - $R2
  IntOp $R1 $R1 * 1375
  IntOp $R1 $R1 / 1000
  IntOp $R1 $R1 + $uiPad
  IntOp $R1 $R1 - 1375
  IntOp $R2 $R2 * 2750
  IntOp $R2 $R2 / 1000
  System::Call 'gdiplus::GdipCreateSolidFill(i R3, *p .R4)'
  System::Call 'gdiplus::GdipFillEllipseI(p $uiG, p R4, i R0, i R1, i R2, i R2)'
  System::Call 'gdiplus::GdipDeleteBrush(p R4)'
FunctionEnd
!macro uiDot X Y R COLOR
  StrCpy $R0 ${X}
  StrCpy $R1 ${Y}
  StrCpy $R2 ${R}
  StrCpy $R3 0xFF${COLOR}
  Call ${UI}uiDot
!macroend
!define uiDot "!insertmacro uiDot"

# 下落中的雪点：$R5 横坐标，$R6 半径，$R7 颜色，$R8 一轮的毫秒数，$R9 起始时刻；$0 是当前时间
Function ${UI}uiFlake
  IntOp $1 $0 + $R9
  IntOp $1 $1 % $R8
  IntOp $1 $1 * 1000
  IntOp $1 $1 / $R8
  !ifdef BUILD_UNINSTALLER
    IntOp $1 1000 - $1            # 卸载时雪点往上飘走
  !endif
  ${if} $1 < 200
    IntOp $2 $1 * 255
    IntOp $2 $2 / 200
  ${elseif} $1 > 850
    IntOp $2 1000 - $1
    IntOp $2 $2 * 255
    IntOp $2 $2 / 150
  ${else}
    StrCpy $2 255
  ${endif}
  IntOp $2 $2 << 24
  IntOp $R3 $2 | $R7
  StrCpy $R0 $R5
  IntOp $R1 $1 * 56
  IntOp $R1 $R1 / 10
  IntOp $R1 $R1 + 800
  IntOp $R2 $1 * 55
  IntOp $R2 $R2 / 100
  IntOp $R2 $R2 + 450
  IntOp $R2 $R2 * $R6
  IntOp $R2 $R2 / 1000
  Call ${UI}uiDot
FunctionEnd
!macro uiFlake X R COLOR PERIOD FROM
  StrCpy $R5 ${X}
  StrCpy $R6 ${R}
  StrCpy $R7 0x${COLOR}
  StrCpy $R8 ${PERIOD}
  StrCpy $R9 ${FROM}
  Call ${UI}uiFlake
!macroend
!define uiFlake "!insertmacro uiFlake"

# 箭头，从尖端往两臂画 $R0（0–10000）那么长；$R1 是画笔
Function ${UI}uiArrow
  IntOp $R2 $R0 * 3712
  IntOp $R2 $R2 / 10000
  IntOp $R3 $R0 * 3575
  IntOp $R3 $R3 / 10000
  IntOp $R4 $uiPad + 11137
  IntOp $R5 24000 - $R2
  IntOp $R6 24000 + $R2
  IntOp $R7 $R4 - $R3
  System::Call '*(i R5, i R7, i 24000, i R4, i R6, i R7)p.R8'
  System::Call 'gdiplus::GdipDrawLinesI(p $uiG, p R1, p R8, i 3)'
  System::Free $R8
FunctionEnd
!macro uiArrow LENGTH PEN
  StrCpy $R0 ${LENGTH}
  StrCpy $R1 ${PEN}
  Call ${UI}uiArrow
!macroend
!define uiArrow "!insertmacro uiArrow"

Function ${UI}uiArt
  ${if} $uiStage == "run"
  ${andIf} $uiCalm = 0
    System::Call 'kernel32::GetTickCount()i.r0'
    IntOp $0 $0 & 0x3FFFFFFF
    ${uiFlake} 5600 860 EFF5FD 2400 0
    ${uiFlake} 5600 860 EFF5FD 2400 800
    ${uiFlake} 5600 860 EFF5FD 2400 1600
    ${uiFlake} 3500 440 93BAF0 3200 500
    ${uiFlake} 3700 400 93BAF0 3200 2100
    ${uiFlake} 7600 420 93BAF0 3600 1100
    ${uiFlake} 7400 380 93BAF0 3600 2900
  ${else}
    ${uiDot} 5600 5800 840 EFF5FD
    ${uiDot} 5600 3850 650 BCD4F6
    ${uiDot} 5600 2200 490 BCD4F6
    ${uiDot} 3500 4600 420 93BAF0
    ${uiDot} 7700 4100 390 93BAF0
    ${uiDot} 3900 2700 350 93BAF0
    ${uiDot} 7200 2100 310 93BAF0
  ${endif}
  ${if} $uiStage == "run"
    ${uiArrow} 10000 $uiPenEmpty
    !ifdef BUILD_UNINSTALLER
      IntOp $0 10000 - $uiAt
    !else
      StrCpy $0 $uiAt
    !endif
    ${if} $0 > 0
      ${uiArrow} $0 $uiPenFull
    ${endif}
  ${else}
    ${uiArrow} 10000 $uiPenFull
  ${endif}
FunctionEnd

# ---------- 画一帧 ----------
!ifndef BUILD_UNINSTALLER
  !macro uiCheckBox X W HWND ON
    ${if} ${ON} = 1
      StrCpy $0 $uiPenRing
    ${else}
      StrCpy $0 $uiPenBox
    ${endif}
    StrCpy $1 0
    ${if} $uiHover = ${HWND}
      StrCpy $1 ${UI_HOVER}
    ${endif}
    IntOp $2 ${X} + 75
    ${uiBox} $2 29475 1450 1450 650 $1 $0
    ${if} ${ON} = 1
      IntOp $3 ${X} + 450
      IntOp $4 ${X} + 678
      IntOp $5 ${X} + 1150
      System::Call '*(i r3, i 30235, i r4, i 30463, i r5, i 29973)p.r6'
      System::Call 'gdiplus::GdipDrawLinesI(p $uiG, p $uiPenTick, p r6, i 3)'
      System::Free $6
    ${endif}
    ${if} $uiFocus = ${HWND}
      ${uiRing} ${X} 29400 ${W} 1600 400
    ${endif}
  !macroend
!endif

Function ${UI}uiPaint
  !ifdef BUILD_UNINSTALLER
    StrCpy $0 "$uiStage $uiPad $uiHover $uiFocus $uiTitle"
  !else
    SendMessage $uiDesk ${BM_GETCHECK} 0 0 $uiDeskOn
    SendMessage $uiAll ${BM_GETCHECK} 0 0 $uiAllOn
    StrCpy $0 "$uiStage $uiPad $uiHover $uiFocus $uiTitle $uiDeskOn $uiAllOn $uiPath"
  !endif
  ${if} $uiStage != "run"
  ${andIf} $0 == $uiSeen
    Return
  ${endif}
  StrCpy $uiSeen $0

  System::Call 'gdi32::SelectObject(p $uiDC, p $uiBmp)p.r9'
  System::Call 'gdiplus::GdipCreateFromHDC(p $uiDC, *p .s)'
  Pop $uiG
  System::Call 'gdiplus::GdipSetSmoothingMode(p $uiG, i 4)'
  System::Call 'gdiplus::GdipSetPixelOffsetMode(p $uiG, i 4)'
  System::Call 'gdiplus::GdipGraphicsClear(p $uiG, i ${UI_BLUE})'
  System::Call 'gdiplus::GdipSetWorldTransform(p $uiG, p $uiMatrix)'
  Push $9

  # 右上角的最小化和关闭
  ${if} $uiHover = $uiMin
  ${orIf} $uiFocus = $uiMin
    ${uiBox} 40000 0 4000 3400 100 ${UI_HOVER} 0
  ${endif}
  ${if} $uiStage != "run"
    ${if} $uiHover = $uiClose
    ${orIf} $uiFocus = $uiClose
      ${uiBox} 44000 0 4000 3400 100 ${UI_HOVER} 0
    ${endif}
  ${endif}
  System::Call 'gdiplus::GdipDrawLineI(p $uiG, p $uiPenIcon, i 41600, i 1700, i 42400, i 1700)'
  StrCpy $0 $uiPenIcon
  ${if} $uiStage == "run"
    StrCpy $0 $uiPenDim           # 安装到一半不能关
  ${endif}
  System::Call 'gdiplus::GdipDrawLineI(p $uiG, p r0, i 45650, i 1350, i 46350, i 2050)'
  System::Call 'gdiplus::GdipDrawLineI(p $uiG, p r0, i 46350, i 1350, i 45650, i 2050)'

  Call ${UI}uiArt

  # 按钮
  ${if} $uiStage != "run"
    StrCpy $0 0xFFFFFFFF
    ${if} $uiHover = $uiGo
      StrCpy $0 0xFFE9F0F9
    ${endif}
    ${uiBox} $uiGoX $uiGoY $uiGoW $uiGoH 1200 $0 0
    ${if} $uiFocus = $uiGo
      ${uiRing} $uiGoX $uiGoY $uiGoW $uiGoH 1200
    ${endif}
    ${if} $uiAltText != ""
      StrCpy $0 0
      ${if} $uiHover = $uiAlt
        StrCpy $0 ${UI_HOVER}
      ${endif}
      IntOp $1 $uiAltX + 50
      IntOp $2 $uiGoY + 50
      IntOp $3 $uiAltW - 100
      IntOp $4 $uiGoH - 100
      ${uiBox} $1 $2 $3 $4 1200 $0 $uiPenLine
      ${if} $uiFocus = $uiAlt
        ${uiRing} $uiAltX $uiGoY $uiAltW $uiGoH 1200
      ${endif}
    ${endif}
  ${endif}

  !ifndef BUILD_UNINSTALLER
    ${if} $uiStage == "ready"
      ${if} $uiHover = $uiMove
        ${uiBox} $uiMoveX 26000 3800 2400 1200 ${UI_HOVER} 0
      ${endif}
      ${if} $uiFocus = $uiMove
        IntOp $0 $uiMoveX + 200
        ${uiBox} $0 26000 3400 2400 1200 0 $uiPenRing
      ${endif}
      !insertmacro uiCheckBox $uiDeskX $uiDeskW $uiDesk $uiDeskOn
      !insertmacro uiCheckBox $uiAllX $uiAllW $uiAll $uiAllOn
    ${endif}
  !endif

  System::Call 'gdiplus::GdipDeleteGraphics(p $uiG)'

  # 文字用 GDI 写，和 Windows 里其他文字的清晰度一致
  System::Call 'gdi32::SetBkMode(p $uiDC, i 1)'
  ${if} $uiStage == "run"
    IntOp $0 $uiAt / 100
    ${uiText} "$0%" $uiFontBig ${UI_TEXT} 6 24000 21500
    ${uiText} "正在${UI_VERB} Snowfall，请稍候…" $uiFont ${UI_PALE} 6 24000 25300
  ${else}
    IntOp $1 $uiGoX * 2
    IntOp $1 $1 + $uiGoW
    IntOp $1 $1 / 2
    IntOp $2 $uiGoH / 2
    IntOp $2 $2 + $uiGoY
    ${uiText} $uiGoText $uiFont ${UI_INK} 6 $1 $2
    ${if} $uiAltText != ""
      IntOp $1 $uiAltW / 2
      IntOp $1 $1 + $uiAltX
      ${uiText} $uiAltText $uiFont ${UI_TEXT} 6 $1 $2
    ${endif}
    ${if} $uiStage == "ready"
      ${uiText} "Snowfall" $uiFontName ${UI_TEXT} 6 24000 18900
      !ifndef BUILD_UNINSTALLER
        ${uiText} $uiPath $uiFont ${UI_PALE} 0 $uiPathX 27200
        IntOp $1 $uiMoveX + 600
        ${uiText} "更改" $uiFontLink ${UI_TEXT} 0 $1 27200
        IntOp $1 $uiDeskX + 2300
        ${uiText} "创建桌面快捷方式" $uiFont ${UI_TEXT} 0 $1 30200
        IntOp $1 $uiAllX + 2300
        ${uiText} "为所有用户安装" $uiFont ${UI_TEXT} 0 $1 30200
      !endif
    ${else}
      ${if} $uiLine2 == ""
        ${uiText} $uiTitle $uiFontTitle ${UI_TEXT} 6 24000 19700
        ${uiText} $uiLine1 $uiFont ${UI_PALE} 6 24000 23000
      ${else}
        ${uiText} $uiTitle $uiFontTitle ${UI_TEXT} 6 24000 18900
        ${uiText} $uiLine1 $uiFont ${UI_PALE} 6 24000 21700
        ${uiText} $uiLine2 $uiFont ${UI_PALE} 6 24000 23700
      ${endif}
    ${endif}
  ${endif}

  System::Call 'user32::GetDC(p $uiPic)p.r1'
  System::Call 'gdi32::BitBlt(p r1, i 0, i 0, i $uiW, i $uiH, p $uiDC, i 0, i 0, i 0x00CC0020)'
  System::Call 'user32::ReleaseDC(p $uiPic, p r1)'
  Pop $9
  System::Call 'gdi32::SelectObject(p $uiDC, p r9)'    # 位图还给图片控件，系统要重画时它自己能画
FunctionEnd

# ---------- 布局 ----------
Function ${UI}uiPut
  ${uiPx} $R1 $R1
  ${uiPx} $R2 $R2
  ${uiPx} $R3 $R3
  ${uiPx} $R4 $R4
  System::Call 'user32::MoveWindow(p R0, i R1, i R2, i R3, i R4, i 0)'
  ShowWindow $R0 ${SW_SHOW}
FunctionEnd
!macro uiPut HWND X Y W H
  StrCpy $R0 ${HWND}
  StrCpy $R1 ${X}
  StrCpy $R2 ${Y}
  StrCpy $R3 ${W}
  StrCpy $R4 ${H}
  Call ${UI}uiPut
!macroend
!define uiPut "!insertmacro uiPut"

Function ${UI}uiLayout
  StrCpy $uiSeen ""
  ShowWindow $uiAlt ${SW_HIDE}
  !ifndef BUILD_UNINSTALLER
    ShowWindow $uiMove ${SW_HIDE}
    ShowWindow $uiDesk ${SW_HIDE}
    ShowWindow $uiAll ${SW_HIDE}
  !endif

  ${if} $uiStage == "run"
    StrCpy $uiPadTo 5400
    ShowWindow $uiGo ${SW_HIDE}
    ShowWindow $uiClose ${SW_HIDE}
    GetDlgItem $0 $HWNDPARENT 2
    EnableWindow $0 0             # 取消键不可用时，Esc 和 Alt+F4 也不会关掉窗口
    System::Call 'user32::SetFocus(p $uiMin)'
    Return
  ${endif}

  ShowWindow $uiClose ${SW_SHOW}
  GetDlgItem $0 $HWNDPARENT 2
  EnableWindow $0 1

  !ifndef BUILD_UNINSTALLER
    ${if} $uiStage == "ready"
      StrCpy $uiPadTo 3400
      StrCpy $uiGoText "立即安装"
      StrCpy $uiAltText ""
      StrCpy $uiTitle ""
      StrCpy $uiGoX 15000
      StrCpy $uiGoY 21600
      StrCpy $uiGoW 18000
      StrCpy $uiGoH 3600

      # 路径太长时中间用省略号代替
      ${uiPx} $0 39200
      StrCpy $1 $INSTDIR
      System::Call 'gdi32::SelectObject(p $uiDC, p $uiFont)p.r2'
      System::Call 'shlwapi::PathCompactPathW(p $uiDC, w r1r1, i r0)'
      System::Call 'gdi32::SelectObject(p $uiDC, p r2)'
      StrCpy $uiPath $1
      ${uiMeasure} $0 $uiPath $uiFont
      IntOp $1 $0 + 3800
      IntOp $uiPathX 48000 - $1
      IntOp $uiPathX $uiPathX / 2
      IntOp $uiMoveX $uiPathX + $0
      ${uiPut} $uiMove $uiMoveX 26000 3800 2400

      ${uiMeasure} $uiDeskW "创建桌面快捷方式" $uiFont
      ${uiMeasure} $uiAllW "为所有用户安装" $uiFont
      IntOp $uiDeskW $uiDeskW + 2300
      IntOp $uiAllW $uiAllW + 2300
      IntOp $uiDeskX 46000 - $uiDeskW
      IntOp $uiDeskX $uiDeskX - $uiAllW
      IntOp $uiDeskX $uiDeskX / 2
      IntOp $uiAllX $uiDeskX + $uiDeskW
      IntOp $uiAllX $uiAllX + 2000
      ${uiPut} $uiDesk $uiDeskX 29200 $uiDeskW 2000
      ${uiPut} $uiAll $uiAllX 29200 $uiAllW 2000
    ${endif}
  !endif

  ${if} $uiStage != "ready"
    ${if} $uiLine2 == ""
      StrCpy $uiPadTo 4200
      StrCpy $uiGoY 26000
    ${else}
      StrCpy $uiPadTo 3400
      StrCpy $uiGoY 26600
    ${endif}
    StrCpy $uiGoH 3200
    ${uiMeasure} $uiGoW $uiGoText $uiFont
    IntOp $uiGoW $uiGoW + 3400
    ${if} $uiGoW < 8000
      StrCpy $uiGoW 8000
    ${endif}
    IntOp $uiGoX 48000 - $uiGoW
    ${if} $uiAltText != ""
      ${uiMeasure} $uiAltW $uiAltText $uiFont
      IntOp $uiAltW $uiAltW + 3400
      ${if} $uiAltW < 8000
        StrCpy $uiAltW 8000
      ${endif}
      IntOp $uiAltX $uiGoX - $uiAltW
      IntOp $uiAltX $uiAltX - 1000
      IntOp $uiAltX $uiAltX / 2
      IntOp $uiGoX $uiAltX + $uiAltW
      IntOp $uiGoX $uiGoX + 1000
      SendMessage $uiAlt ${WM_SETTEXT} 0 "STR:$uiAltText"
      ${uiPut} $uiAlt $uiAltX $uiGoY $uiAltW $uiGoH
    ${else}
      IntOp $uiGoX $uiGoX / 2
    ${endif}
  ${endif}
  SendMessage $uiGo ${WM_SETTEXT} 0 "STR:$uiGoText"
  ${uiPut} $uiGo $uiGoX $uiGoY $uiGoW $uiGoH
  SendMessage $uiPage ${WM_NEXTDLGCTL} $uiGo 1
FunctionEnd

# 完成、失败、需要确认，用的是同一种版式
!macro uiSay STAGE NEXT TITLE LINE1 LINE2 ALT GO
  StrCpy $uiStage ${STAGE}
  StrCpy $uiNext ${NEXT}
  StrCpy $uiTitle `${TITLE}`
  StrCpy $uiLine1 `${LINE1}`
  StrCpy $uiLine2 `${LINE2}`
  StrCpy $uiAltText `${ALT}`
  StrCpy $uiGoText `${GO}`
  Call ${UI}uiLayout
!macroend
!define uiSay "!insertmacro uiSay"

# ---------- 安装前的检查 ----------
!ifndef BUILD_UNINSTALLER
  !define /math UI_NEED ${APP_64_UNPACKED_SIZE} / 1024

  # 兆字节写成“1.5 GB”或“800 MB”：$0 → $0
  Function uiAmount
    ${if} $0 >= 1000
      IntOp $1 $0 * 10
      IntOp $1 $1 / 1024
      IntOp $2 $1 % 10
      IntOp $1 $1 / 10
      StrCpy $0 "$1.$2 GB"
    ${else}
      StrCpy $0 "$0 MB"
    ${endif}
  FunctionEnd

  # 磁盘剩余的兆字节：$0 路径 → $1 磁盘，$2 剩余；读不到时 $2 为空
  Function uiFree
    ${GetRoot} $0 $1
    StrCpy $2 ""
    System::Call 'kernel32::GetDiskFreeSpaceExW(w "$1\", *l .r2, p 0, p 0)i.r3'
    ${if} $3 = 0
      StrCpy $2 ""
      Return
    ${endif}
    System::Int64Op $2 / 1048576
    Pop $2
  FunctionEnd

  # 有问题时直接换成提示并返回 $0 = 0
  Function uiCheck
    StrCpy $0 $TEMP
    Call uiFree
    StrCpy $4 $1
    StrCpy $5 $2
    StrCpy $0 $INSTDIR
    Call uiFree
    ${if} $2 == ""
      ${uiSay} note back "安装位置不可用" "找不到磁盘 $1，它可能已断开连接。" "请更改安装位置后重试。" "退出" "返回"
      StrCpy $0 0
      Return
    ${endif}
    # 安装时先解压到临时文件夹再复制过去，两处在同一个磁盘上就要加在一起
    IntOp $6 ${UI_NEED} * 2
    StrCpy $7 ${UI_NEED}
    ${if} $4 == $1
      IntOp $7 $7 + $6
    ${elseif} $5 != ""
    ${andIf} $5 < $6
      StrCpy $1 $4
      StrCpy $2 $5
      StrCpy $7 $6
    ${endif}
    ${if} $2 < $7
      StrCpy $8 $1
      StrCpy $0 $2
      Call uiAmount
      StrCpy $9 $0
      StrCpy $0 $7
      Call uiAmount
      ${uiSay} note back "磁盘空间不足" "安装需要约 $0 可用空间，磁盘 $8 仅剩 $9。" "请清理磁盘或更改安装位置后重试。" "退出" "返回"
      StrCpy $0 0
      Return
    ${endif}

    ${if} $uiAllOn = 0
      ClearErrors
      CreateDirectory $INSTDIR
      FileOpen $1 "$INSTDIR\.snowfall-write-test" w
      ${if} ${Errors}
        ${uiSay} note back "无法写入安装位置" "当前账户没有该文件夹的写入权限。" "请更改安装位置，或勾选“为所有用户安装”。" "退出" "返回"
        StrCpy $0 0
        Return
      ${endif}
      FileClose $1
      Delete "$INSTDIR\.snowfall-write-test"
      RMDir $INSTDIR
    ${endif}
    StrCpy $0 1
  FunctionEnd
!endif

Function ${UI}uiConfirmRunning
  ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $0
  ${if} $0 = 0
    !ifdef BUILD_UNINSTALLER
      ${uiSay} note start "Snowfall 正在运行" "卸载前需要关闭 Snowfall，正在进行的下载将会停止。" "" "取消" "关闭并卸载"
    !else
      ${uiSay} note start "Snowfall 正在运行" "安装前需要关闭 Snowfall，未完成的下载会保留进度。" "" "取消" "关闭并安装"
    !endif
    StrCpy $0 0
  ${else}
    StrCpy $0 1
  ${endif}
FunctionEnd

# ---------- 开始安装或卸载 ----------
Function ${UI}uiStart
  # 弹出管理员授权时会卡住消息循环，先停掉动画
  ${NSD_KillTimer} ${UI}uiTick
  System::Call 'kernel32::GetModuleFileNameW(p 0, w .r1, i ${NSIS_MAX_STRLEN})'
  StrCpy $uiWorker 0
  StrCpy $5 0

  !ifdef BUILD_UNINSTALLER
    ${if} $installMode == "all"
      StrCpy $2 "/S /allusers _?=$INSTDIR"
    ${else}
      StrCpy $2 "/S /currentuser _?=$INSTDIR"
    ${endif}
    ${GetSize} $INSTDIR "/S=0K" $uiTotal $3 $4
  !else
    StrCpy $2 "/S --ui-worker"
    ${if} $uiDeskOn = 0
      StrCpy $2 "$2 --no-desktop-shortcut"
    ${endif}
    ${if} $uiAllOn = 1
      StrCpy $2 "$2 /allusers /D=$INSTDIR"
    ${else}
      StrCpy $2 "$2 /currentuser /D=$INSTDIR"
    ${endif}
    # 要写的总量：安装包里的压缩包、解压、复制、留底，单位 KB
    IntOp $uiTotal ${APP_64_UNPACKED_SIZE} * 2
    FileOpen $3 $1 r
    FileSeek $3 0 END $4
    FileClose $3
    IntOp $4 $4 / 512
    IntOp $uiTotal $uiTotal + $4

    ${if} $uiAllOn = 1
    ${andIfNot} ${UAC_IsAdmin}
      StrCpy $5 1
      System::Call '*(i 60, i 0x800140, p $HWNDPARENT, w "runas", w r1, w r2, w "$TEMP", i 0, p 0, p 0, p 0, p 0, i 0, p 0, p 0)p.r3'
      System::Call 'shell32::ShellExecuteExW(p r3)i.r4 ?e'
      Pop $6
      ${if} $4 <> 0
        System::Call '*$3(i, i, p, p, p, p, p, i, p, p, p, p, i, p, p .s)'
        Pop $uiWorker
      ${endif}
      System::Free $3
    ${endif}
  !endif

  ${if} $5 = 0
    StrCpy $2 '"$1" $2'
    System::Call '*(&i68)p.r3'
    System::Call '*$3(i 68)'
    System::Call 'kernel32::CreateProcessW(p 0, w r2, p 0, p 0, i 0, i 0, p 0, w "$TEMP", p r3, @ r4)i.r6'
    ${if} $6 <> 0
      System::Call '*$4(p .s, p .r7)'
      Pop $uiWorker
      System::Call 'kernel32::CloseHandle(p r7)'
    ${endif}
    System::Free $3
    StrCpy $6 0
  ${endif}

  ${if} $uiWorker <> 0
    StrCpy $uiStage run
    StrCpy $uiAt 0
    StrCpy $uiAim 0
    StrCpy $uiExit ""
    StrCpy $uiLooked 0
    System::Call 'kernel32::GetTickCount()i.s'
    Pop $uiBegan
    Call ${UI}uiLayout
  !ifndef BUILD_UNINSTALLER
    ${elseif} $6 = 1223            # 用户在授权窗口点了“否”
      StrCpy $uiStage ready
      Call uiLayout
  !endif
  ${else}
    Call ${UI}uiFailed
  ${endif}
  ${NSD_CreateTimer} ${UI}uiTick 15
FunctionEnd

Function ${UI}uiFailed
  !ifdef BUILD_UNINSTALLER
    ${uiSay} note start "卸载未完成" "部分文件正在使用，未能删除。" "请关闭 Snowfall 后重试，或重新启动电脑后再卸载。" "退出" "重试"
  !else
    ${uiSay} note start "安装未完成" "安装文件未能全部写入，可能正在被其他程序使用。" "请关闭 Snowfall 后重试，或重新启动电脑后再安装。" "退出" "重试"
  !endif
FunctionEnd

# 进行中的每一帧：看进度、看是否结束
Function ${UI}uiWork
  System::Call 'kernel32::GetTickCount()i.r0'
  ${if} $uiExit == ""
    System::Call 'kernel32::WaitForSingleObject(p $uiWorker, i 0)i.r1'
    ${if} $1 = 0
      System::Call 'kernel32::GetExitCodeProcess(p $uiWorker, *i .s)'
      Pop $uiExit
      System::Call 'kernel32::CloseHandle(p $uiWorker)'
      !ifdef BUILD_UNINSTALLER
        ${if} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
          StrCpy $uiExit 1
        ${endif}
      !else
        ${ifNot} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
          StrCpy $uiExit 1
        ${endif}
      !endif
      ${if} $uiExit <> 0
        Call ${UI}uiFailed
        Return
      ${endif}
      StrCpy $uiAim 10000
    ${else}
      IntOp $1 $0 - $uiLooked
      ${if} $1 > 200
      ${orIf} $1 < 0
        StrCpy $uiLooked $0
        Call ${UI}uiLook
      ${endif}
    ${endif}
  ${endif}

  # 画面上的进度平滑地追上实际进度，整段至少走 1.2 秒
  IntOp $1 $uiAim - $uiAt
  ${if} $1 > 0
    IntOp $1 $1 / 8
    IntOp $1 $1 + 5
    ${if} $1 > 125
      StrCpy $1 125
    ${endif}
    IntOp $uiAt $uiAt + $1
    ${if} $uiAt > $uiAim
      StrCpy $uiAt $uiAim
    ${endif}
    StrCpy $uiLooked $0
  ${elseif} $uiAt >= 10000
    IntOp $1 $0 - $uiLooked
    ${if} $1 > 300                  # 让 100% 停留一下再换画面
      !ifdef BUILD_UNINSTALLER
        ${uiSay} done quit "卸载完成" "Snowfall 已从此电脑中移除。" "" "" "关闭"
      !else
        ${uiSay} done launch "安装完成" "Snowfall 已可以使用。" "" "关闭" "启动 Snowfall"
      !endif
    ${endif}
  ${endif}
FunctionEnd

# 估算实际进度，放进 $uiAim；只增不减，没结束前最多 99%
Function ${UI}uiLook
  StrCpy $2 0
  !ifdef BUILD_UNINSTALLER
    ${GetSize} $INSTDIR "/S=0K" $3 $4 $5
    IntOp $3 $uiTotal - $3
  !else
    # 安装进程已经写了多少字节
    StrCpy $3 0
    System::Call 'kernel32::GetProcessIoCounters(p $uiWorker, @ r4)i.r5'
    ${if} $5 <> 0
      System::Call '*$4(l, l, l, l, l .r3)'
      System::Int64Op $3 / 1024
      Pop $3
    ${endif}
  !endif
  ${if} $3 > 0
    IntOp $4 $uiTotal / 990
    IntOp $4 $4 + 1
    IntOp $2 $3 / $4
    IntOp $2 $2 * 10
  ${else}
    # 读不到时按时间估算，越往后越慢，不会走到头
    System::Call 'kernel32::GetTickCount()i.r4'
    IntOp $4 $4 - $uiBegan
    ${if} $4 > 1500
      IntOp $4 $4 - 1500
      IntOp $5 $4 + 12000
      IntOp $4 $4 / 10
      IntOp $4 $4 * 9
      IntOp $5 $5 / 1000
      IntOp $2 $4 / $5
    ${endif}
  ${endif}
  ${if} $2 > 9900
    StrCpy $2 9900
  ${endif}
  ${if} $2 > $uiAim
    StrCpy $uiAim $2
  ${endif}
FunctionEnd

# ---------- 每一帧 ----------
Function ${UI}uiTick
  System::Store S
  System::Call 'user32::GetCursorPos(@ r0)'
  System::Call '*$0(i .r1, i .r2)'
  System::Call 'user32::WindowFromPoint(i r1, i r2)p.s'
  Pop $uiHover
  System::Call 'user32::GetParent(p $uiHover)p.r0'
  ${if} $0 <> $uiPage
  ${orIf} $uiHover = $uiDrag
    StrCpy $uiHover -1
  ${endif}
  System::Call 'user32::GetFocus()p.s'
  Pop $uiFocus
  ${if} $uiKeys = 0                      # 按过 Tab 才显示选中框
    StrCpy $uiFocus -1
    System::Call 'user32::GetForegroundWindow()p.r0'
    ${if} $0 = $HWNDPARENT
      System::Call 'user32::GetAsyncKeyState(i 9)i.r0'
      IntOp $uiKeys $0 & 0x8000
    ${endif}
  ${endif}

  ${if} $uiPad <> $uiPadTo
    IntOp $0 $uiPadTo - $uiPad
    IntOp $1 $0 / 5
    ${if} $1 = 0
    ${orIf} $uiCalm = 1
      StrCpy $1 $0
    ${endif}
    IntOp $uiPad $uiPad + $1
  ${endif}

  ${if} $uiStage == "run"
    Call ${UI}uiWork
  ${endif}
  Call ${UI}uiPaint
  System::Store L
FunctionEnd

# ---------- 点击 ----------
Function ${UI}uiOnDrag
  Pop $0
  # 发消息让系统接着处理拖动；直接调用会卡在这里，动画就停了
  System::Call 'user32::ReleaseCapture()'
  System::Call 'user32::PostMessage(p $HWNDPARENT, i 0xA1, i 2, i 0)'
FunctionEnd

Function ${UI}uiOnMin
  Pop $0
  ShowWindow $HWNDPARENT ${SW_MINIMIZE}
FunctionEnd

# 按钮回调里直接 Quit 不起作用，要先离开这一页，由 uiPage 收尾
Function ${UI}uiQuit
  System::Call 'user32::PostMessage(p $HWNDPARENT, i 0x408, i 1, i 0)'
FunctionEnd

Function ${UI}uiOnClose
  Pop $0
  ${if} $uiStage != "run"
    Call ${UI}uiQuit
  ${endif}
FunctionEnd

Function ${UI}uiOnAlt
  Pop $0
  !ifndef BUILD_UNINSTALLER
    ${if} $uiAltText == "取消"
      StrCpy $uiStage ready
      Call uiLayout
      Return
    ${endif}
  !endif
  Call ${UI}uiQuit
FunctionEnd

Function ${UI}uiOnGo
  Pop $0
  ${if} $uiStage == "run"
    Return
  ${endif}
  !ifdef BUILD_UNINSTALLER
    ${if} $uiNext == "quit"
      Call un.uiQuit
      Return
    ${endif}
    ${if} $uiNext == "ask"
      Call un.uiConfirmRunning
      ${if} $0 = 0
        Return
      ${endif}
    ${endif}
    Call un.uiStart
  !else
    ${if} $uiStage == "ready"
      Call uiCheck
      ${if} $0 = 0
        Return
      ${endif}
      Call uiConfirmRunning
      ${if} $0 = 0
        Return
      ${endif}
    ${elseif} $uiNext == "back"
      StrCpy $uiStage ready
      Call uiLayout
      Return
    ${elseif} $uiNext == "launch"
      # 安装程序可能带着管理员权限，要以普通用户身份启动 Snowfall
      ${StdUtils.ExecShellAsUser} $0 "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "open" ""
      ${if} $0 == "error"
        Exec '"$INSTDIR\${APP_EXECUTABLE_FILENAME}"'
      ${endif}
      Call uiQuit
      Return
    ${endif}
    Call uiStart
  !endif
FunctionEnd

!ifndef BUILD_UNINSTALLER
  Function uiOnDesk
    Pop $0
  FunctionEnd

  Function uiOnAll
    Pop $0
    SendMessage $uiAll ${BM_GETCHECK} 0 0 $uiAllOn
    ${if} $uiAllOn = 1
      !insertmacro setInstallModePerAllUsers
    ${else}
      !insertmacro setInstallModePerUser
    ${endif}
    Call uiLayout
    SendMessage $uiPage ${WM_NEXTDLGCTL} $uiAll 1
  FunctionEnd

  # 选文件夹用资源管理器那种窗口，老系统上才用树形的
  Function uiOnMove
    Pop $0
    ${NSD_KillTimer} uiTick
    ${GetParent} $INSTDIR $R1
    StrCpy $R0 ""
    System::Call 'ole32::CoCreateInstance(g "{DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7}", p 0, i 1, g "{D57C7288-D4AD-4768-BE02-9D969532D960}", *p .r0)i.r1'
    ${if} $1 = 0
      System::Call '$0->9(i 0x860)i'
      System::Call '$0->17(w "选择安装位置")i'
      ${if} ${FileExists} "$R1\*.*"
        System::Call 'shell32::SHCreateItemFromParsingName(w R1, p 0, g "{43826D1E-E718-42EE-BC55-A1E261C37BFE}", *p .r2)i.r3'
        ${if} $3 = 0
          System::Call '$0->12(p r2)i'
          System::Call '$2->2()i'
        ${endif}
      ${endif}
      System::Call '$0->3(p $HWNDPARENT)i.r1'
      ${if} $1 = 0
        System::Call '$0->20(*p .r2)i.r3'
        ${if} $3 = 0
          System::Call '$2->5(i 0x80058000, *w .R0)i'
          System::Call '$2->2()i'
        ${endif}
      ${endif}
      System::Call '$0->2()i'
    ${else}
      nsDialogs::SelectFolderDialog "选择安装位置" $R1
      Pop $R0
      ${if} $R0 == "error"
        StrCpy $R0 ""
      ${endif}
    ${endif}

    ${if} $R0 != ""
      # 固定放进 Snowfall 子文件夹：卸载时会清空安装位置，不能直接用别人的文件夹
      StrCpy $0 $R0 1 -1
      ${if} $0 == "\"
        StrCpy $R0 $R0 -1
      ${endif}
      ${GetFileName} $R0 $0
      ${if} $0 != "${APP_FILENAME}"
        StrCpy $R0 "$R0\${APP_FILENAME}"
      ${endif}
      StrCpy $INSTDIR $R0
      Call uiLayout
    ${endif}
    ${NSD_CreateTimer} uiTick 15
  FunctionEnd
!endif

# ---------- 建窗口 ----------
Function ${UI}uiInit
  StrCpy $uiReady 0
  ${if} ${isUpdated}
    Return
  ${endif}
  !ifndef BUILD_UNINSTALLER
    ${if} ${UAC_IsInnerInstance}
      Return
    ${endif}
  !endif

  System::Call '*(i 1, p 0, i 0, i 0)p.r0'
  StrCpy $2 ""
  System::Call 'gdiplus::GdiplusStartup(*p .r1, p r0, p 0)i.r2'
  System::Free $0
  ${if} $2 != "0"
    Return
  ${endif}

  System::Call 'user32::GetDC(p 0)p.r3'
  System::Call 'gdi32::GetDeviceCaps(p r3, i 88)i.s'
  Pop $uiDpi
  ${if} $uiDpi < 96
    StrCpy $uiDpi 96
  ${endif}
  ${uiPx} $uiW 48000
  ${uiPx} $uiH 34000
  System::Call 'gdi32::CreateCompatibleDC(p r3)p.s'
  Pop $uiDC
  System::Call 'user32::ReleaseDC(p 0, p r3)'
  System::Call '*(i 40, i $uiW, i -$uiH, &i2 1, &i2 24, i 0, i 0, i 0, i 0, i 0, i 0)p.r0'
  System::Call 'gdi32::CreateDIBSection(p 0, p r0, i 0, *p .r1, p 0, i 0)p.s'
  Pop $uiBmp
  System::Free $0
  System::Call '*(i 0, i 0, i 9600, i 9600)p.r0'
  System::Call '*(i 0, i 0, i $uiDpi, i 0, i 0, i $uiDpi)p.r1'
  System::Call 'gdiplus::GdipCreateMatrix3I(p r0, p r1, *p .s)i.r2'
  Pop $uiMatrix
  System::Free $0
  System::Free $1
  ${if} $2 != "0"
  ${orIf} $uiBmp = 0
    Return
  ${endif}

  ${uiMakeFont} $uiFont 1300 400 0 "Microsoft YaHei UI"
  ${uiMakeFont} $uiFontTitle 2000 400 0 "Microsoft YaHei UI"
  ${uiMakeFont} $uiFontName 2000 600 0 "Segoe UI Semibold"
  ${uiMakeFont} $uiFontBig 3200 600 0 "Segoe UI Semibold"
  ${uiPen} $uiPenFull 0xFFFFFFFF 0x4500E800
  ${uiPen} $uiPenEmpty ${UI_EMPTY} 0x4500E800
  ${uiPen} $uiPenIcon 0xFFDCE9FC 0x42F00000
  ${uiPen} $uiPenDim ${UI_LINE} 0x42F00000
  ${uiPen} $uiPenLine ${UI_LINE} 0x42C80000
  ${uiPen} $uiPenRing 0xFFFFFFFF 0x43160000
  !ifndef BUILD_UNINSTALLER
    ${uiMakeFont} $uiFontLink 1300 400 1 "Microsoft YaHei UI"
    ${uiPen} $uiPenBox 0xFFDCE9FC 0x43160000
    ${uiPen} $uiPenTick 0xFFFFFFFF 0x432F0000
  !endif

  # 系统里关掉了动画的话，雪点不动
  System::Call 'user32::SystemParametersInfo(i 0x1042, i 0, *i .r0, i 0)'
  StrCpy $uiCalm 0
  ${if} $0 = 0
    StrCpy $uiCalm 1
  ${endif}

  # 去掉标题栏和边框，屏幕居中，带阴影；Windows 11 上是圆角
  System::Call 'user32::SetWindowLong(p $HWNDPARENT, i -16, i 0x820A0000)'
  System::Call 'user32::SetWindowLong(p $HWNDPARENT, i -20, i 0x00050000)'
  System::Call 'user32::GetClassLong(p $HWNDPARENT, i -26)i.r0'
  IntOp $0 $0 | 0x20000
  System::Call 'user32::SetClassLong(p $HWNDPARENT, i -26, i r0)'
  System::Call 'dwmapi::DwmSetWindowAttribute(p $HWNDPARENT, i 33, *i 2, i 4)'
  System::Call 'user32::SystemParametersInfo(i 0x30, i 0, @ r0, i 0)'
  System::Call '*$0(i .r1, i .r2, i .r3, i .r4)'
  IntOp $1 $1 + $3
  IntOp $1 $1 - $uiW
  IntOp $1 $1 / 2
  IntOp $2 $2 + $4
  IntOp $2 $2 - $uiH
  IntOp $2 $2 / 2
  System::Call 'user32::SetWindowPos(p $HWNDPARENT, p 0, i r1, i r2, i $uiW, i $uiH, i 0x34)'
  SetCtlColors $HWNDPARENT "" 1F6FE0
  StrCpy $uiReady 1
FunctionEnd

Function ${UI}uiPage
  ${if} $uiReady != 1
    Abort
  ${endif}
  InitPluginsDir
  SetOutPath $TEMP                 # 不占住安装位置，否则卸载时删不掉那个文件夹

  # 藏起 NSIS 原来的按钮、标题和分隔线；上一步和下一步也停用，免得回车跳到后面的页面
  GetDlgItem $0 $HWNDPARENT 1018
  System::Call 'user32::GetWindow(p $HWNDPARENT, i 5)p.r1'
  ${do}
    ${if} $1 = 0
      ${break}
    ${endif}
    ${if} $1 <> $0
      ShowWindow $1 ${SW_HIDE}
    ${endif}
    System::Call 'user32::GetWindow(p r1, i 2)p.r1'
  ${loop}
  GetDlgItem $1 $HWNDPARENT 1
  EnableWindow $1 0
  GetDlgItem $1 $HWNDPARENT 3
  EnableWindow $1 0
  System::Call 'user32::MoveWindow(p r0, i 0, i 0, i $uiW, i $uiH, i 0)'

  nsDialogs::Create 1018
  Pop $uiPage
  ${if} $uiPage == "error"
    Abort
  ${endif}
  System::Call 'user32::MoveWindow(p $uiPage, i 0, i 0, i $uiW, i $uiH, i 0)'
  SetCtlColors $uiPage "" 1F6FE0

  # 先建的先轮到 Tab
  ${NSD_CreateButton} 0 0 1 1 ""
  Pop $uiGo
  ${NSD_OnClick} $uiGo ${UI}uiOnGo
  ${NSD_CreateButton} 0 0 1 1 ""
  Pop $uiAlt
  ${NSD_OnClick} $uiAlt ${UI}uiOnAlt
  !ifndef BUILD_UNINSTALLER
    ${NSD_CreateButton} 0 0 1 1 "更改安装位置"
    Pop $uiMove
    ${NSD_OnClick} $uiMove uiOnMove
    ${NSD_CreateCheckBox} 0 0 1 1 "创建桌面快捷方式"
    Pop $uiDesk
    ${NSD_OnClick} $uiDesk uiOnDesk
    ${NSD_Check} $uiDesk
    ${NSD_CreateCheckBox} 0 0 1 1 "为所有用户安装"
    Pop $uiAll
    ${NSD_OnClick} $uiAll uiOnAll
    ${if} $installMode == "all"    # 上次就是装给所有用户的
      ${NSD_Check} $uiAll
    ${endif}
  !endif
  ${NSD_CreateButton} 0 0 1 1 "最小化"
  Pop $uiMin
  ${NSD_OnClick} $uiMin ${UI}uiOnMin
  ${NSD_CreateButton} 0 0 1 1 "关闭"
  Pop $uiClose
  ${NSD_OnClick} $uiClose ${UI}uiOnClose
  ${uiPut} $uiMin 40000 0 4000 3400
  ${uiPut} $uiClose 44000 0 4000 3400

  # 空白处按住可以拖动窗口
  ${NSD_CreateLabel} 0 0 $uiW $uiH ""
  Pop $uiDrag
  ${NSD_OnClick} $uiDrag ${UI}uiOnDrag
  System::Call 'user32::SetWindowPos(p $uiDrag, p 1, i 0, i 0, i 0, i 0, i 0x13)'

  # 最上面这张图不带 SS_NOTIFY，鼠标会穿过它
  nsDialogs::CreateControl STATIC ${WS_CHILD}|${WS_VISIBLE}|${WS_CLIPSIBLINGS}|${SS_BITMAP} 0 0 0 $uiW $uiH ""
  Pop $uiPic
  SendMessage $uiPic 0x172 0 $uiBmp
  System::Call 'user32::SetWindowPos(p $uiPic, p 0, i 0, i 0, i 0, i 0, i 0x13)'

  StrCpy $uiHover -1
  StrCpy $uiFocus -1
  StrCpy $uiKeys 0
  !ifdef BUILD_UNINSTALLER
    ${uiSay} note ask "卸载 Snowfall" "下载记录和设置会保留，已下载的文件不受影响。" "" "取消" "卸载"
  !else
    StrCpy $uiStage ready
    Call uiLayout
  !endif
  StrCpy $uiPad $uiPadTo
  Call ${UI}uiPaint
  ${NSD_CreateTimer} ${UI}uiTick 15
  nsDialogs::Show
  SetErrorLevel 0
  Quit
FunctionEnd
