[Setup]
AppId=cmux-win
AppName=cmux-win
AppVersion={#Version}
VersionInfoVersion={#Version}.0
AppPublisher=cmux-win
AppPublisherURL=https://github.com/kuun993/cmux-win
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
DefaultDirName={localappdata}\Programs\cmux-win
DisableDirPage=yes
DisableProgramGroupPage=yes
ChangesEnvironment=yes
CloseApplications=no
RestartApplications=no
SetupIconFile={#Stage}\app\cmux-win.ico
UninstallDisplayIcon={app}\{#Version}\cmux-win.ico
Compression=lzma2/fast
SolidCompression=yes

[Files]
Source: "{#Stage}\app\*"; DestDir: "{app}\{#Version}"; Excludes: "installed.json"; Flags: recursesubdirs ignoreversion
Source: "{#Stage}\app\installed.json"; DestDir: "{app}\{#Version}"; Flags: ignoreversion; AfterInstall: VerifyRuntime
Source: "{#Stage}\launcher.exe"; DestDir: "{app}\bin"; DestName: "cmux-win.exe"; Flags: ignoreversion; Check: LauncherChanged('cmux-win.exe', '{#LauncherHash}'); BeforeInstall: RetireLauncher('cmux-win.exe')
Source: "{#Stage}\launcher.exe"; DestDir: "{app}\bin"; DestName: "cmux.exe"; Flags: ignoreversion; Check: LauncherChanged('cmux.exe', '{#LauncherHash}'); BeforeInstall: RetireLauncher('cmux.exe')
Source: "{#Stage}\desktop.exe"; DestDir: "{app}\bin"; DestName: "cmux-desktop.exe"; Flags: ignoreversion; Check: LauncherChanged('cmux-desktop.exe', '{#DesktopHash}'); BeforeInstall: RetireLauncher('cmux-desktop.exe')
Source: "{#Stage}\current.txt"; DestDir: "{app}\bin"; Flags: ignoreversion; BeforeInstall: SavePrevious

[Registry]
Root: HKCU; Subkey: "Software\Classes\Directory\shell\cmux-win"; ValueType: string; ValueName: ""; ValueData: "Open in cmux-win"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\Directory\shell\cmux-win"; ValueType: string; ValueName: "Icon"; ValueData: "{app}\bin\cmux-desktop.exe"
Root: HKCU; Subkey: "Software\Classes\Directory\shell\cmux-win\command"; ValueType: string; ValueName: ""; ValueData: """{app}\bin\cmux-desktop.exe"" --folder ""%1\."""
Root: HKCU; Subkey: "Software\Classes\Directory\Background\shell\cmux-win"; ValueType: string; ValueName: ""; ValueData: "Open in cmux-win"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\Directory\Background\shell\cmux-win"; ValueType: string; ValueName: "Icon"; ValueData: "{app}\bin\cmux-desktop.exe"
Root: HKCU; Subkey: "Software\Classes\Directory\Background\shell\cmux-win\command"; ValueType: string; ValueName: ""; ValueData: """{app}\bin\cmux-desktop.exe"" --folder ""%V\."""

[Icons]
Name: "{userprograms}\cmux-win"; AppUserModelID: "com.cmuxwin.desktop"; Filename: "{app}\bin\cmux-desktop.exe"; WorkingDir: "{app}\bin"; IconFilename: "{app}\{#Version}\cmux-win.ico"

[Run]
Filename: "{app}\bin\cmux-desktop.exe"; Description: "Launch cmux-win"; Flags: postinstall nowait skipifsilent

[UninstallDelete]
Type: files; Name: "{app}\bin\previous.txt"

[Code]
var
  Activated: Boolean;

{ Leave matching launchers in place while an update command is running.
  Earlier installations may still have the previous generation of shims. }
function LauncherChanged(Name, Expected: String): Boolean;
var
  Target: String;
begin
  Target := ExpandConstant('{app}\bin\') + Name;
  Result := not FileExists(Target);
  if not Result then
    Result := Lowercase(GetSHA256OfFile(Target)) <> Expected;
end;

procedure RetireLauncher(Name: String);
var
  Target: String;
begin
  Target := ExpandConstant('{app}\bin\') + Name;
  if FileExists(Target) then
    if not RenameFile(Target, ExpandConstant('{tmp}\') + Name) then
      RaiseException('Cannot replace ' + Name + '. Close the launcher and try again.');
end;

procedure RestoreLauncher(Name: String);
var
  Old, Target: String;
begin
  Old := ExpandConstant('{tmp}\') + Name;
  if FileExists(Old) then
  begin
    Target := ExpandConstant('{app}\bin\') + Name;
    if FileExists(Target) then
      DeleteFile(Target);
    if not RenameFile(Old, Target) then
      Log('Cannot restore ' + Name);
  end;
end;

procedure DeinitializeSetup;
begin
  if not Activated then
  begin
    RestoreLauncher('cmux-win.exe');
    RestoreLauncher('cmux.exe');
    RestoreLauncher('cmux-desktop.exe');
  end;
end;

procedure VerifyRuntime;
var
  ResultCode: Integer;
  Dir: String;
begin
  Dir := ExpandConstant('{app}\{#Version}');
  if not FileExists(Dir + '\cmux-pty.exe') or not FileExists(Dir + '\cmux-desktop-host.exe') or
      not FileExists(Dir + '\static\build\runtime.js') or not FileExists(Dir + '\static\build\panels.js') or
      not FileExists(Dir + '\installed.json') or not FileExists(Dir + '\node_modules\playwright-core\cli.js') then
    RaiseException('The Windows components are missing.');
  if not Exec(Dir + '\cmux-win.exe', '--version', Dir, SW_HIDE, ewWaitUntilTerminated, ResultCode) or (ResultCode <> 0) then
    RaiseException('The bundled service failed to start.');
  if not Exec(Dir + '\node.exe', '--check worker.mjs', Dir, SW_HIDE, ewWaitUntilTerminated, ResultCode) or (ResultCode <> 0) then
    RaiseException('The bundled worker is unavailable.');
  if not Exec(Dir + '\node.exe', '-e "require(''playwright-core'')"', Dir, SW_HIDE, ewWaitUntilTerminated, ResultCode) or (ResultCode <> 0) then
    RaiseException('The bundled browser driver failed to start.');
end;

procedure SavePrevious;
var
  Current: String;
  OldVersion: AnsiString;
begin
  Current := ExpandConstant('{app}\bin\current.txt');
  if LoadStringFromFile(Current, OldVersion) and (Trim(String(OldVersion)) <> '{#Version}') then
    if not SaveStringToFile(ExpandConstant('{app}\bin\previous.txt'), OldVersion, False) then
      RaiseException('Cannot save the previous installation version.');
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Bin, Path: String;
begin
  if CurStep = ssPostInstall then
  begin
    Activated := True;
    Bin := ExpandConstant('{app}\bin');
    RegQueryStringValue(HKCU, 'Environment', 'Path', Path);
    if Pos(';' + Lowercase(Bin) + ';', ';' + Lowercase(Path) + ';') = 0 then
    begin
      if (Path <> '') and (Copy(Path, Length(Path), 1) <> ';') then
        Path := Path + ';';
      if RegWriteExpandStringValue(HKCU, 'Environment', 'Path', Path + Bin) then
        RegWriteStringValue(HKCU, 'Software\cmux-win', 'AddedPath', Bin);
    end;
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Bin, Path: String;
  Offset: Integer;
begin
  if (CurUninstallStep = usUninstall) and
      RegQueryStringValue(HKCU, 'Software\cmux-win', 'AddedPath', Bin) and
      (Bin = ExpandConstant('{app}\bin')) then
  begin
    if RegQueryStringValue(HKCU, 'Environment', 'Path', Path) then
    begin
      Path := ';' + Path + ';';
      Offset := Pos(';' + Lowercase(Bin) + ';', Lowercase(Path));
      if Offset > 0 then
      begin
        Delete(Path, Offset, Length(Bin) + 1);
        RegWriteExpandStringValue(HKCU, 'Environment', 'Path', Copy(Path, 2, Length(Path) - 2));
      end;
    end;
    RegDeleteValue(HKCU, 'Software\cmux-win', 'AddedPath');
    RegDeleteKeyIfEmpty(HKCU, 'Software\cmux-win');
  end;
end;
