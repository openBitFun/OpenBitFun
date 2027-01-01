; Inno Setup 6 script for OpenBitFun Desktop on Windows.
; Invoked by `scripts/windows-installer.mjs` via `ISCC.exe /D...`.

#ifndef AppName
  #define AppName "OpenBitFun"
#endif
#ifndef AppVersion
  #define AppVersion "2.0.0"
#endif
#ifndef AppPublisher
  #define AppPublisher "OpenBitFun Team"
#endif
#ifndef AppId
  #define AppId "com.openbitfun.desktop"
#endif
#ifndef AppExeName
  #define AppExeName "openbitfun-desktop.exe"
#endif
#ifndef InstallDirName
  #define InstallDirName "OpenBitFun"
#endif
#ifndef OutputBaseFilename
  #define OutputBaseFilename InstallDirName + "-Desktop-" + AppVersion + "-windows-x64"
#endif
#ifndef SourceDir
  #error "SourceDir must be passed via /DSourceDir=..."
#endif
#ifndef OutputDir
  #error "OutputDir must be passed via /DOutputDir=..."
#endif
#ifndef ArchAllowed
  #define ArchAllowed "x64compatible"
#endif
#ifndef ArchInstallIn64BitMode
  #define ArchInstallIn64BitMode "x64compatible"
#endif
#ifdef AppIcon
  #define ShortcutIcon "nsh\icon.ico"
#else
  #define ShortcutIcon AppExeName
#endif

[Setup]
#ifdef SignWindowsSetup
SignTool=openbitfun
SignedUninstaller=yes
#endif
AppId={#AppId}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher={#AppPublisher}
DefaultDirName={autopf}\{#InstallDirName}
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
ArchitecturesAllowed={#ArchAllowed}
ArchitecturesInstallIn64BitMode={#ArchInstallIn64BitMode}
OutputDir={#OutputDir}
OutputBaseFilename={#OutputBaseFilename}
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
RestartApplications=no
UninstallDisplayIcon={app}\{#AppExeName}
#ifdef AppIcon
SetupIconFile={#AppIcon}
#endif

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
; Keep these at the start of the solid archive. Setup stores each source once.
; Elevated maintenance must not run or copy binaries from a per-user install.
#if FileExists(SourceDir + "\remote-desktop\rustdesk\openbitfun-rustdesk.exe")
  #define HasDesktopHost
Source: "{#SourceDir}\openbitfun-rd-service.exe"; Flags: dontcopy
Source: "{#SourceDir}\remote-desktop\rustdesk\openbitfun-rustdesk.exe"; Flags: dontcopy
Source: "{#SourceDir}\remote-desktop\rustdesk\LICENCE"; Flags: dontcopy
Source: "{#SourceDir}\remote-desktop\rustdesk\NOTICES.txt"; Flags: dontcopy
#endif
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\{#AppExeName}"; IconFilename: "{app}\{#ShortcutIcon}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExeName}"; IconFilename: "{app}\{#ShortcutIcon}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#AppExeName}"; Description: "{cm:LaunchProgram,{#StringChange(AppName, '&', '&&')}}"; Flags: nowait postinstall skipifsilent runasoriginaluser

; Without the application nobody could switch remote desktop control off again.
; Uninstalling for one user withdraws that user's approval at the service, which
; needs no administrator. Uninstalling for all users removes the service.
[UninstallRun]
Filename: "{app}\openbitfun-rd-service.exe"; Parameters: "--revoke"; Flags: runhidden skipifdoesntexist; RunOnceId: "RevokeRemoteDesktop"; Check: not IsAdminInstallMode
Filename: "{app}\openbitfun-rd-service.exe"; Parameters: "--remove"; Flags: runhidden skipifdoesntexist; RunOnceId: "RemoveRemoteDesktopService"; Check: IsAdminInstallMode

[Code]
var
  IsUpgrade: Boolean;
  PreviousBundleSaved: Boolean;

#ifdef HasDesktopHost
procedure UpdateProtectedHost;
var
  Code: Integer;
begin
  if not IsAdmin then Exit;
  try
    ExtractTemporaryFile('openbitfun-rd-service.exe');
    ExtractTemporaryFile('openbitfun-rustdesk.exe');
    ExtractTemporaryFile('LICENCE');
    ExtractTemporaryFile('NOTICES.txt');
    if not Exec(ExpandConstant('{tmp}\openbitfun-rd-service.exe'),
      '--update-host-if-needed', ExpandConstant('{tmp}'), SW_HIDE, ewWaitUntilTerminated, Code)
      or (Code <> 0) then
      Log('Could not update the protected remote desktop host. Retry from device settings.');
  except
    Log('Could not extract the remote desktop update: ' + GetExceptionMessage);
  end;
end;

function InitializeSetup: Boolean;
begin
  { An elevated maintenance pass only consumes the installer's embedded files.
    Never continue into an all-users installation, even on error. }
  Result := ExpandConstant('{param:OBFHOSTONLY|0}') <> '1';
  if not Result then UpdateProtectedHost;
end;

procedure RefreshDesktopHost;
var
  Code: Integer;
begin
  if not FileExists(ExpandConstant('{commonpf64}\OpenBitFun Remote Desktop Service\openbitfun-rustdesk.exe')) then Exit;
  if IsAdmin then
    UpdateProtectedHost
  else if Exec(ExpandConstant('{app}\openbitfun-rd-service.exe'), '--host-update-needed',
    ExpandConstant('{app}'), SW_HIDE, ewWaitUntilTerminated, Code) and (Code = 0) then
  begin
    { Ask once, with the original Setup publisher. A declined prompt leaves
      the existing host and manual update entry intact. }
    if not ShellExec('runas', ExpandConstant('{srcexe}'),
      '/ALLUSERS /OBFHOSTONLY=1 /VERYSILENT /SUPPRESSMSGBOXES /SP- /NORESTART',
      '', SW_HIDE, ewWaitUntilTerminated, Code) then
      Log('Remote desktop update deferred: ' + SysErrorMessage(Code));
  end;
end;
#endif

procedure PruneWebBundle;
var
  Paths: TArrayOfString;
  ResultCode: Integer;
begin
  SetArrayLength(Paths, 1);
  Paths[0] := ExpandConstant('{app}\nsh-web');
  if not SaveStringsToUTF8File(ExpandConstant('{tmp}\web-root.txt'), Paths, False) then Exit;
  if not Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
    '-NoProfile -NonInteractive -EncodedCommand {#PruneWebBundle}',
    ExpandConstant('{tmp}'), SW_HIDE, ewWaitUntilTerminated, ResultCode)
    or (ResultCode <> 0) then
    Log('Could not prune the previous web bundle. Existing files were retained where possible.');
end;

#if AppId == "com.openbitfun.desktop"
procedure NotifyLegacyInstallation;
var
  Version, OldExe, LinkPath, Notice: String;
  Shell, Shortcut: Variant;
begin
  if WizardSilent then Exit;
  if not RegQueryStringValue(HKCU,
    'Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenBitFun',
    'DisplayVersion', Version) then Exit;
  if Copy(Version, 1, 2) <> '1.' then Exit;
  OldExe := ExpandConstant('{localappdata}\OpenBitFun\openbitfun-desktop.exe');
  if not FileExists(OldExe) or
     (CompareText(OldExe, ExpandConstant('{app}\{#AppExeName}')) = 0) then Exit;

  Notice := 'OpenBitFun ' + Version + ' is still installed at ' + OldExe + '.' + #13#10;
  LinkPath := ExpandConstant('{userprograms}\OpenBitFun.lnk');
  if FileExists(LinkPath) then
  begin
    try
      Shell := CreateOleObject('WScript.Shell');
      Shortcut := Shell.CreateShortcut(LinkPath);
      if CompareText(Shortcut.TargetPath, OldExe) = 0 then
        Notice := Notice + 'Your Start menu shortcut still opens that version. ' +
          'Replace it with a shortcut to the new application.' + #13#10;
    except
      Log('Could not inspect the previous Start menu shortcut.');
    end;
  end;
  MsgBox(Notice + #13#10 + 'Use ' + ExpandConstant('{app}\{#AppExeName}') +
    ' to start the new version. When ready, uninstall only the 1.x version ' +
    'in Windows Settings and keep your application data.', mbInformation, MB_OK);
end;
#endif

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssInstall then
  begin
    IsUpgrade := FileExists(ExpandConstant('{app}\openbitfun-package.json'));
    PreviousBundleSaved := IsUpgrade and
      FileCopy(ExpandConstant('{app}\nsh-web\ui-bundle.json'),
        ExpandConstant('{tmp}\previous-ui-bundle.json'), True);
  end;
#ifdef HasDesktopHost
  if (CurStep = ssPostInstall) and IsUpgrade then RefreshDesktopHost;
#endif
  if (CurStep = ssPostInstall) and PreviousBundleSaved then PruneWebBundle;
#if AppId == "com.openbitfun.desktop"
  if CurStep = ssPostInstall then NotifyLegacyInstallation;
#endif
end;
