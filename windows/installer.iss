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
Source: "{#Stage}\app\*"; DestDir: "{app}\{#Version}"; Flags: recursesubdirs ignoreversion
Source: "{#Stage}\launcher.exe"; DestDir: "{app}\bin"; DestName: "cmux-win.exe"; Flags: onlyifdoesntexist
Source: "{#Stage}\launcher.exe"; DestDir: "{app}\bin"; DestName: "cmux.exe"; Flags: onlyifdoesntexist
Source: "{#Stage}\current.txt"; DestDir: "{app}\bin"; Flags: ignoreversion; BeforeInstall: VerifyRuntime

[Icons]
Name: "{userprograms}\cmux-win"; Filename: "{app}\{#Version}\pythonw.exe"; Parameters: "-B ""{app}\{#Version}\launch.py"""; WorkingDir: "{app}\{#Version}"; IconFilename: "{app}\{#Version}\cmux-win.ico"

[Run]
Filename: "{app}\{#Version}\pythonw.exe"; Parameters: "-B ""{app}\{#Version}\launch.py"""; Description: "Launch cmux-win"; Flags: postinstall nowait skipifsilent

[Code]
procedure VerifyRuntime;
var
  ResultCode: Integer;
  Dir: String;
begin
  Dir := ExpandConstant('{app}\{#Version}');
  if not Exec(Dir + '\python.exe', '-B -c "import aiohttp, winpty, webview, clr, playwright.async_api, updates; from cryptography.hazmat.primitives.asymmetric import ed25519"', Dir, SW_HIDE, ewWaitUntilTerminated, ResultCode) or (ResultCode <> 0) then
    RaiseException('The bundled Windows runtime failed to start.');
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Bin, Path: String;
begin
  if CurStep = ssPostInstall then
  begin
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
