; Tymp Studio — Windows Setup Installer Script (Inno Setup 6)
; Produces a single LZMA2-compressed modern installer supporting:
;   - Per-user zero-UAC default install (%LOCALAPPDATA%\Programs\Tymp Studio) with optional All-Users admin mode
;   - Seamless in-place upgrades remembering previous install directory, tasks, and privilege mode
;   - Optional .tymp file association ("Open with Tymp Studio") & Desktop / Start Menu shortcuts
;   - Clean bundling of tymp-studio.exe, tymp-studio-server.exe, tymp-server.exe, C99 core/, svs_worker/, audio_worker/
;   - Preserves user workspaces, settings, downloaded SVS voicebanks & ONNX models across upgrade/uninstall

#ifndef AppVersion
  #define AppVersion "1.7.5"
#endif
#ifndef AppNumericVersion
  #define AppNumericVersion "1.7.5.0"
#endif
#ifndef RepoRoot
  #define RepoRoot "..\..\.."
#endif
#ifndef StageDir
  #define StageDir "..\..\..\dist\windows-stage"
#endif
#ifndef OutDir
  #define OutDir "..\..\..\dist"
#endif
#ifndef OutBase
  #define OutBase "tymp-studio-v" + AppVersion + "-windows-amd64-setup"
#endif

[Setup]
AppId={{B6A1D3E7-4F92-4E8B-9A21-7C3E8F04B12A}
AppName=Tymp Studio
AppVersion={#AppVersion}
AppVerName=Tymp Studio {#AppVersion}
AppPublisher=Tymp Studio
AppPublisherURL=https://xingxu-fz.fun/
AppSupportURL=https://github.com/fanmm01/tymp-studio/issues
AppUpdatesURL=https://github.com/fanmm01/tymp-studio/releases
DefaultDirName={autopf}\Tymp Studio
DefaultGroupName=Tymp Studio
DisableProgramGroupPage=yes
UsePreviousAppDir=yes
UsePreviousGroup=yes
UsePreviousTasks=yes
UsePreviousPrivileges=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
WizardImageFile={#RepoRoot}\build\windows\installer\wizard-banner.bmp
WizardSmallImageFile={#RepoRoot}\build\windows\installer\wizard-small.bmp
SetupIconFile={#RepoRoot}\build\windows\icon.ico
UninstallDisplayIcon={app}\tymp-studio.exe
UninstallDisplayName=Tymp Studio {#AppVersion}
LicenseFile={#RepoRoot}\LICENSE
OutputDir={#OutDir}
OutputBaseFilename={#OutBase}
ChangesAssociations=yes
CloseApplications=yes
CloseApplicationsFilter=*.exe
RestartApplications=yes
VersionInfoVersion={#AppNumericVersion}
VersionInfoProductName=Tymp Studio
VersionInfoProductVersion={#AppVersion}
VersionInfoDescription=Tymp Studio — .tymp 现代化跨平台文本记谱工作站安装程序
VersionInfoCopyright=Copyright (c) 2026 Tymp Studio (Apache-2.0)

[Languages]
Name: "chinesesimplified"; MessagesFile: "compiler:Default.isl,ChineseSimplified.isl"
Name: "english"; MessagesFile: "compiler:Default.isl"

[CustomMessages]
chinesesimplified.AdditionalTasks=附加功能：
chinesesimplified.AssocTympTask=关联 .tymp 乐谱文件（双击直接用 Tymp Studio 打开）
chinesesimplified.TympFileDesc=Tymp 文本乐谱文件
chinesesimplified.UninstallTymp=卸载 Tymp Studio
english.AdditionalTasks=Additional options:
english.AssocTympTask=Associate .tymp score files with Tymp Studio
english.TympFileDesc=Tymp Music Score File
english.UninstallTymp=Uninstall Tymp Studio

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"
Name: "assoc_tymp"; Description: "{cm:AssocTympTask}"; GroupDescription: "{cm:AdditionalTasks}"

[Files]
Source: "{#StageDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\Tymp Studio"; Filename: "{app}\tymp-studio.exe"; WorkingDir: "{userdocs}"
Name: "{autoprograms}\{cm:UninstallTymp}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\Tymp Studio"; Filename: "{app}\tymp-studio.exe"; WorkingDir: "{userdocs}"; Tasks: desktopicon

[Registry]
; HKA resolves to HKCU in per-user mode and HKLM in all-users admin mode (zero UAC mismatch)
Root: HKA; Subkey: "Software\Classes\.tymp"; ValueType: string; ValueName: ""; ValueData: "TympStudio.Score"; Flags: uninsdeletevalue; Tasks: assoc_tymp
Root: HKA; Subkey: "Software\Classes\TympStudio.Score"; ValueType: string; ValueName: ""; ValueData: "{cm:TympFileDesc}"; Flags: uninsdeletekey; Tasks: assoc_tymp
Root: HKA; Subkey: "Software\Classes\TympStudio.Score\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: "{app}\tymp-studio.exe,0"; Tasks: assoc_tymp
Root: HKA; Subkey: "Software\Classes\TympStudio.Score\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\tymp-studio.exe"" ""%1"""; Tasks: assoc_tymp

[Run]
; Always launch as the non-elevated desktop user so WebView2 never deadlocks under Admin elevation
Filename: "{app}\tymp-studio.exe"; Description: "{cm:LaunchProgram,Tymp Studio}"; WorkingDir: "{userdocs}"; Flags: nowait postinstall runasoriginaluser; Check: ShouldLaunchAfterInstall

[Code]
function ShouldLaunchAfterInstall: Boolean;
var
  I: Integer;
begin
  Result := True;
  for I := 1 to ParamCount do
  begin
    if CompareText(ParamStr(I), '/NORUN') = 0 then
    begin
      Result := False;
      Exit;
    end;
  end;
end;
