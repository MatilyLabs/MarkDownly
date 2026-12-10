!macro MarkdownOpenWith extension
  WriteRegStr SHCTX "Software\Classes\.${extension}\OpenWithProgids" "MarkDownly.Markdown" ""
  WriteRegStr SHCTX "Software\MarkDownly\Capabilities\FileAssociations" ".${extension}" "MarkDownly.Markdown"
  WriteRegStr SHCTX "Software\Classes\Applications\MarkDownly.exe\SupportedTypes" ".${extension}" ""
!macroend

!macro RemoveMarkdownOpenWith extension
  DeleteRegValue SHCTX "Software\Classes\.${extension}\OpenWithProgids" "MarkDownly.Markdown"
  DeleteRegKey /ifempty SHCTX "Software\Classes\.${extension}\OpenWithProgids"
!macroend

!macro NSIS_HOOK_PREFINISHPAGE
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW MarkdownDefaultsButton
!macroend

Function MarkdownDefaultsButton
  ${NSD_CreateButton} 120u 142u 146u 15u "Choose default Markdown app..."
  Pop $0
  ${NSD_OnClick} $0 OpenMarkdownDefaults
FunctionEnd

Function OpenMarkdownDefaults
  Pop $0
  ClearErrors
  ExecShell "open" "ms-settings:defaultapps?registeredAppUser=MarkDownly"
  IfErrors 0 +2
    ExecShell "open" "ms-settings:defaultapps"
FunctionEnd

!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr SHCTX "Software\Classes\MarkDownly.Markdown" "" "Markdown document"
  WriteRegStr SHCTX "Software\Classes\MarkDownly.Markdown\DefaultIcon" "" "$\"$INSTDIR\icons\markdown.ico$\",0"
  WriteRegStr SHCTX "Software\Classes\MarkDownly.Markdown\shell\open\command" "" "$\"$INSTDIR\MarkDownly.exe$\" $\"%1$\""
  WriteRegStr SHCTX "Software\Classes\Applications\MarkDownly.exe" "FriendlyAppName" "MarkDownly"
  WriteRegStr SHCTX "Software\Classes\Applications\MarkDownly.exe\shell\open\command" "" "$\"$INSTDIR\MarkDownly.exe$\" $\"%1$\""
  WriteRegStr SHCTX "Software\MarkDownly\Capabilities" "ApplicationName" "MarkDownly"
  WriteRegStr SHCTX "Software\MarkDownly\Capabilities" "ApplicationDescription" "A tiny MD viewer and editor"
  WriteRegStr SHCTX "Software\MarkDownly\Capabilities" "ApplicationIcon" "$\"$INSTDIR\MarkDownly.exe$\",0"
  WriteRegStr SHCTX "Software\RegisteredApplications" "MarkDownly" "Software\MarkDownly\Capabilities"
  !insertmacro MarkdownOpenWith "md"
  !insertmacro MarkdownOpenWith "markdown"
  !insertmacro MarkdownOpenWith "mdown"
  !insertmacro MarkdownOpenWith "mkd"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  !insertmacro RemoveMarkdownOpenWith "md"
  !insertmacro RemoveMarkdownOpenWith "markdown"
  !insertmacro RemoveMarkdownOpenWith "mdown"
  !insertmacro RemoveMarkdownOpenWith "mkd"
  DeleteRegKey SHCTX "Software\Classes\MarkDownly.Markdown"
  DeleteRegKey SHCTX "Software\Classes\Applications\MarkDownly.exe"
  DeleteRegKey SHCTX "Software\MarkDownly\Capabilities"
  DeleteRegValue SHCTX "Software\RegisteredApplications" "MarkDownly"
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend
