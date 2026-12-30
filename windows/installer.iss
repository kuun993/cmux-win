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
DisableDirPage=auto
AlwaysShowDirOnReadyPage=yes
SetupMutex=cmux-win-Setup
ShowLanguageDialog=no
LanguageDetectionMethod=uilanguage
UsePreviousLanguage=no
DisableProgramGroupPage=yes
ChangesEnvironment=yes
CloseApplications=no
RestartApplications=no
SetupIconFile={#Stage}\app\cmux-win.ico
UninstallDisplayIcon={app}\{#Version}\cmux-win.ico
Compression=lzma2/fast
SolidCompression=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "chinesesimp"; MessagesFile: "{#Stage}\ChineseSimplified.isl"

[CustomMessages]
english.OpenFolder=Open in cmux-win
chinesesimp.OpenFolder=在 cmux-win 中打开
english.Maintenance=Manage cmux-win
chinesesimp.Maintenance=维护 cmux-win
english.Installed=Detected cmux-win %1
chinesesimp.Installed=检测到已安装的 cmux-win %1
english.KeepData=Settings and workspaces are preserved by default. To change folders, uninstall and run Setup again.
chinesesimp.KeepData=默认保留设置和工作区。若要更换目录，请先卸载，再运行安装程序。
english.Upgrade=Upgrade to {#Version}
chinesesimp.Upgrade=升级到 {#Version}
english.Repair=Repair {#Version}
chinesesimp.Repair=修复 {#Version}
english.Newer=A newer version is installed. Use that installer to repair it.
chinesesimp.Newer=已安装更新版本。请用对应版本的安装程序修复。
english.RemoveFailed=The installed uninstaller could not be started. Repair the installation and try again.
chinesesimp.RemoveFailed=无法启动已安装的卸载程序，请先修复后重试。
english.Move=To install in a different folder, uninstall the existing copy first.
chinesesimp.Move=如需更换目录，请先卸载原有版本。
english.InvalidFolder=Choose a folder outside the cmux-win data folder. The path cannot contain a semicolon.
chinesesimp.InvalidFolder=请选择 cmux-win 数据目录之外的文件夹，路径不能包含分号。
english.Busy=Save your work, close cmux-win (including the tray), run "cmux-win stop" and retry.
chinesesimp.Busy=请保存工作，退出 cmux-win 窗口和托盘程序，执行“cmux-win stop”停止服务后重试。
english.InvalidRuntime=The bundled runtime is missing or failed validation. Download the installer again.
chinesesimp.InvalidRuntime=安装包运行组件缺失或校验失败，请重新下载安装包。
english.BackupFailed=Unable to back up %1. Close any programs using this file and try again.
chinesesimp.BackupFailed=无法备份 %1。请关闭占用文件的程序后重试。
english.RestoreFailed=Some files could not be restored. The backup is in %1.
chinesesimp.RestoreFailed=部分文件无法恢复，备份保留在 %1。
english.Cleanup=Also remove cmux-win settings, workspaces, terminal history, tasks, templates and logs from %1?%n%nChoose No to keep them for a future installation.
chinesesimp.Cleanup=是否同时删除 %1 中的 cmux-win 设置、工作区、终端历史、任务记录、模板和日志？%n%n选择“否”将在重新安装时保留这些数据。
english.ConfirmCleanup=Delete this data permanently? This cannot be undone. Project files and external credentials will be kept.
chinesesimp.ConfirmCleanup=确定永久删除上述数据吗？此操作不可撤销。项目文件和外部凭据将会保留。
english.CleanupFailed=Some cmux-win data could not be removed. Check %1.
chinesesimp.CleanupFailed=部分 cmux-win 数据无法删除，请检查 %1。

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
Source: "{#Stage}\app\*"; DestDir: "{app}\{#Version}"; Flags: recursesubdirs ignoreversion
Source: "{#Stage}\launcher.exe"; DestDir: "{app}\bin"; DestName: "cmux-win.exe"; Flags: ignoreversion; Check: LauncherChanged('cmux-win.exe', '{#LauncherHash}')
Source: "{#Stage}\launcher.exe"; DestDir: "{app}\bin"; DestName: "cmux.exe"; Flags: ignoreversion; Check: LauncherChanged('cmux.exe', '{#LauncherHash}')
Source: "{#Stage}\desktop.exe"; DestDir: "{app}\bin"; DestName: "cmux-desktop.exe"; Flags: ignoreversion; Check: LauncherChanged('cmux-desktop.exe', '{#DesktopHash}')
Source: "{#Stage}\current.txt"; DestDir: "{app}\bin"; Flags: ignoreversion

[Registry]
Root: HKCU; Subkey: "Software\Classes\Directory\shell\cmux-win"; ValueType: string; ValueName: ""; ValueData: "{cm:OpenFolder}"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\Directory\shell\cmux-win"; ValueType: string; ValueName: "Icon"; ValueData: "{app}\bin\cmux-desktop.exe"
Root: HKCU; Subkey: "Software\Classes\Directory\shell\cmux-win\command"; ValueType: string; ValueName: ""; ValueData: """{app}\bin\cmux-desktop.exe"" --folder ""%1\."""
Root: HKCU; Subkey: "Software\Classes\Directory\Background\shell\cmux-win"; ValueType: string; ValueName: ""; ValueData: "{cm:OpenFolder}"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\Directory\Background\shell\cmux-win"; ValueType: string; ValueName: "Icon"; ValueData: "{app}\bin\cmux-desktop.exe"
Root: HKCU; Subkey: "Software\Classes\Directory\Background\shell\cmux-win\command"; ValueType: string; ValueName: ""; ValueData: """{app}\bin\cmux-desktop.exe"" --folder ""%V\."""

[Icons]
Name: "{userprograms}\cmux-win"; AppUserModelID: "com.cmuxwin.desktop"; Filename: "{app}\bin\cmux-desktop.exe"; WorkingDir: "{app}\bin"; IconFilename: "{app}\{#Version}\cmux-win.ico"
Name: "{userprograms}\{cm:UninstallProgram,cmux-win}"; Filename: "{uninstallexe}"
Name: "{userdesktop}\cmux-win"; AppUserModelID: "com.cmuxwin.desktop"; Filename: "{app}\bin\cmux-desktop.exe"; WorkingDir: "{app}\bin"; IconFilename: "{app}\{#Version}\cmux-win.ico"; Tasks: desktopicon

[Run]
Filename: "{app}\bin\cmux-desktop.exe"; Description: "{cm:LaunchProgram,cmux-win}"; Flags: postinstall nowait skipifsilent

[UninstallDelete]
Type: files; Name: "{app}\bin\previous.txt"

[Code]
const
  UninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\cmux-win_is1';
  ReparsePoint = $400;

var
  InstalledDir, InstalledVersion, BackupDir, Staged: String;
  Maintenance: TInputOptionWizardPage;
  Backups: TStringList;
  NewerInstalled, Removing, Activated, CreatedPrevious: Boolean;

function GetFileAttributes(FileName: String): Integer;
  external 'GetFileAttributesW@kernel32.dll stdcall';
function OpenExclusive(FileName: String; Access, Share, Security, Creation, Flags, Template: Integer): Integer;
  external 'CreateFileW@kernel32.dll stdcall';
function CloseHandle(Handle: Integer): Boolean;
  external 'CloseHandle@kernel32.dll stdcall';

function InUse(FileName: String): Boolean;
var
  Handle: Integer;
begin
  Result := False;
  if not FileExists(FileName) then Exit;
  Handle := OpenExclusive(FileName, $40000000, 0, 0, 3, 0, 0);
  Result := Handle = -1;
  if Result then Log('Cannot open for writing: ' + FileName)
  else CloseHandle(Handle);
end;

function RuntimeBusy(Dir: String): Boolean;
begin
  Result := InUse(Dir + '\cmux-win.exe') or InUse(Dir + '\cmux-pty.exe') or
    InUse(Dir + '\cmux-desktop-host.exe') or InUse(Dir + '\node.exe');
end;

procedure InitializeWizard;
var
  Existing, Package: Int64;
  Action: String;
begin
  if not RegQueryStringValue(HKCU, UninstallKey, 'Inno Setup: App Path', InstalledDir) then Exit;
  RegQueryStringValue(HKCU, UninstallKey, 'DisplayVersion', InstalledVersion);
  if StrToVersion(InstalledVersion, Existing) and StrToVersion('{#Version}', Package) then
    NewerInstalled := ComparePackedVersion(Existing, Package) > 0;
  if WizardSilent then Exit;

  Maintenance := CreateInputOptionPage(wpWelcome, CustomMessage('Maintenance'),
    FmtMessage(CustomMessage('Installed'), [InstalledVersion]),
    InstalledDir + #13#10#13#10 + CustomMessage('KeepData'), True, False);
  if NewerInstalled then Action := CustomMessage('Newer')
  else if InstalledVersion = '{#Version}' then Action := CustomMessage('Repair')
  else Action := CustomMessage('Upgrade');
  Maintenance.Add(Action);
  Maintenance.Add(ExpandConstant('{cm:UninstallProgram,cmux-win}'));
  Maintenance.SelectedValueIndex := 0;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  Uninstaller: String;
  ExitCode: Integer;
begin
  Result := True;
  if Maintenance = nil then Exit;
  if (CurPageID <> Maintenance.ID) or (Maintenance.SelectedValueIndex <> 1) then Exit;

  Result := False;
  RegQueryStringValue(HKCU, UninstallKey, 'UninstallString', Uninstaller);
  Uninstaller := RemoveQuotes(Uninstaller);
  if (CompareText(ExtractFileDir(Uninstaller), InstalledDir) <> 0) or
      (CompareText(ExtractFileName(Uninstaller), 'unins000.exe') <> 0) or
      not Exec(Uninstaller, '', ExpandConstant('{tmp}'), SW_SHOW, ewWaitUntilTerminated, ExitCode) then
    MsgBox(CustomMessage('RemoveFailed'), mbError, MB_OK)
  else if ExitCode = 0 then
  begin
    Removing := True;
    WizardForm.Close;
  end;
end;

procedure CancelButtonClick(CurPageID: Integer; var Cancel, Confirm: Boolean);
begin
  if Removing then Confirm := False;
end;

function VerifyRuntime(Dir: String): Boolean;
var
  ResultCode: Integer;
begin
  Result := FileExists(Dir + '\cmux-pty.exe') and FileExists(Dir + '\cmux-desktop-host.exe') and
    FileExists(Dir + '\static\build\runtime.js') and FileExists(Dir + '\static\build\panels.js') and
    FileExists(Dir + '\installed.json') and FileExists(Dir + '\node_modules\playwright-core\cli.js') and
    Exec(Dir + '\cmux-win.exe', '--version', Dir, SW_HIDE, ewWaitUntilTerminated, ResultCode) and (ResultCode = 0) and
    Exec(Dir + '\node.exe', '--check worker.mjs', Dir, SW_HIDE, ewWaitUntilTerminated, ResultCode) and (ResultCode = 0) and
    Exec(Dir + '\node.exe', '-e "require(''playwright-core'')"', Dir, SW_HIDE, ewWaitUntilTerminated, ResultCode) and (ResultCode = 0);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Dir, Data: String;
begin
  Dir := RemoveBackslashUnlessRoot(WizardDirValue);
  Data := ExpandConstant('{localappdata}\cmux-win');
  if (InstalledDir <> '') and (CompareText(InstalledDir, Dir) <> 0) then
    Result := CustomMessage('Move')
  else if NewerInstalled then
    Result := CustomMessage('Newer')
  else if (Pos(';', Dir) > 0) or (Pos(Lowercase(AddBackslash(Data)), Lowercase(AddBackslash(Dir))) = 1) then
    Result := CustomMessage('InvalidFolder')
  else if RuntimeBusy(Dir + '\{#Version}') then
    Result := CustomMessage('Busy')
  else
  begin
    { BeforeInstall/AfterInstall exceptions do not abort Inno Setup. Validate
      the complete, pristine payload before writing to an installed folder. }
    ExtractTemporaryFiles('{app}\{#Version}\*');
    Staged := ExpandConstant('{tmp}\') + '{app}\{#Version}';
    if not VerifyRuntime(Staged) then
      Result := CustomMessage('InvalidRuntime');
  end;
  if Result <> '' then Log(Result);
end;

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

{ Keep backups on the installation volume to support custom drives. Only
  touch files in this package; never move or recursively delete a user folder. }
procedure Backup(Target: String; MoveAside: Boolean);
var
  Saved: String;
  Success: Boolean;
begin
  if not FileExists(Target) then Exit;
  if BackupDir = '' then
  begin
    Saved := ExpandConstant('{app}\') + ExtractFileName(ExpandConstant('{tmp}'));
    if not CreateDir(Saved) then RaiseException(FmtMessage(CustomMessage('BackupFailed'), [Target]));
    BackupDir := Saved;
  end;
  Saved := BackupDir + '\' + IntToStr(Backups.Count);
  if MoveAside then Success := RenameFile(Target, Saved)
  else Success := CopyFile(Target, Saved, True);
  if not Success then RaiseException(FmtMessage(CustomMessage('BackupFailed'), [Target]));
  Backups.Add(Target);
end;

procedure BackupRuntime(SourceDir, DestDir: String);
var
  Entry: TFindRec;
begin
  if not DirExists(DestDir) then Exit;
  if FindFirst(SourceDir + '\*', Entry) then
  try
    repeat
      if (Entry.Name <> '.') and (Entry.Name <> '..') then
      begin
        if Entry.Attributes and FILE_ATTRIBUTE_DIRECTORY <> 0 then
          BackupRuntime(SourceDir + '\' + Entry.Name, DestDir + '\' + Entry.Name)
        else
          Backup(DestDir + '\' + Entry.Name, True);
      end;
    until not FindNext(Entry);
  finally
    FindClose(Entry);
  end;
end;

procedure PrepareBackup;
var
  Bin, Previous: String;
  Current: AnsiString;
  Parsed: Int64;
begin
  Backups := TStringList.Create;
  Bin := ExpandConstant('{app}\bin\');
  Previous := Bin + 'previous.txt';
  BackupRuntime(Staged, ExpandConstant('{app}\{#Version}'));
  if LauncherChanged('cmux-win.exe', '{#LauncherHash}') then Backup(Bin + 'cmux-win.exe', True);
  if LauncherChanged('cmux.exe', '{#LauncherHash}') then Backup(Bin + 'cmux.exe', True);
  if LauncherChanged('cmux-desktop.exe', '{#DesktopHash}') then Backup(Bin + 'cmux-desktop.exe', True);
  Backup(Bin + 'current.txt', False);
  { A damaged pointer must not destroy a valid rollback selection during repair. }
  if LoadStringFromFile(Bin + 'current.txt', Current) and StrToVersion(Trim(String(Current)), Parsed) and
      (Trim(String(Current)) <> '{#Version}') then
  begin
    Backup(Previous, False);
    CreatedPrevious := not FileExists(Previous);
    if not SaveStringToFile(Previous, Current, False) then
      RaiseException(FmtMessage(CustomMessage('BackupFailed'), [Previous]));
  end;
end;

procedure DeinitializeSetup;
var
  I: Integer;
  Saved, Target: String;
  Failed: Boolean;
begin
  if Backups = nil then Exit;
  if not Activated and CreatedPrevious then DeleteFile(ExpandConstant('{app}\bin\previous.txt'));
  Failed := False;
  for I := 0 to Backups.Count - 1 do
  begin
    Saved := BackupDir + '\' + IntToStr(I);
    Target := Backups[I];
    if Activated then
    begin
      if not DeleteFile(Saved) then Log('Cannot delete backup ' + Saved);
    end
    else
    begin
      if FileExists(Target) then DeleteFile(Target);
      if not RenameFile(Saved, Target) then
      begin
        Failed := True;
        Log('Cannot restore ' + Target + ' from ' + Saved);
      end;
    end;
  end;
  Backups.Free;
  if BackupDir <> '' then RemoveDir(BackupDir);
  if Failed then
    SuppressibleMsgBox(FmtMessage(CustomMessage('RestoreFailed'), [BackupDir]), mbError, MB_OK, IDOK);
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Bin, Path: String;
begin
  if CurStep = ssInstall then PrepareBackup
  else if CurStep = ssPostInstall then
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

function InstallationBusy: Boolean;
var
  Root, Data: String;
  Entry: TFindRec;
  Version: Int64;
begin
  Root := ExpandConstant('{app}\');
  Data := ExpandConstant('{localappdata}\cmux-win\');
  Result := InUse(Data + 'server.lock') or InUse(Data + 'update.lock') or
    InUse(Root + 'bin\cmux-win.exe') or InUse(Root + 'bin\cmux.exe') or InUse(Root + 'bin\cmux-desktop.exe');
  if Result then Exit;
  if FindFirst(Root + '*', Entry) then
  try
    repeat
      if (Entry.Attributes and (FILE_ATTRIBUTE_DIRECTORY or ReparsePoint) = FILE_ATTRIBUTE_DIRECTORY) and
          StrToVersion(Entry.Name, Version) and
          (RuntimeBusy(Root + Entry.Name) or InUse(Root + Entry.Name + '\python.exe') or
           InUse(Root + Entry.Name + '\pythonw.exe')) then
      begin
        Result := True;
        Exit;
      end;
    until not FindNext(Entry);
  finally
    FindClose(Entry);
  end;
end;

function InitializeUninstall: Boolean;
begin
  Result := False;
  while InstallationBusy do
  begin
    Log(CustomMessage('Busy'));
    if UninstallSilent or (MsgBox(CustomMessage('Busy'), mbError, MB_RETRYCANCEL) <> IDRETRY) then Exit;
  end;
  Result := True;
end;

procedure OfferCleanup;
var
  Data, Target: String;
  Files: TArrayOfString;
  I: Integer;
  Failed: Boolean;
begin
  Data := ExpandConstant('{localappdata}\cmux-win');
  if UninstallSilent or not DirExists(Data) then Exit;
  if MsgBox(FmtMessage(CustomMessage('Cleanup'), [Data]), mbConfirmation, MB_YESNO or MB_DEFBUTTON2) <> IDYES then Exit;
  if MsgBox(CustomMessage('ConfirmCleanup'), mbConfirmation, MB_YESNO or MB_DEFBUTTON2) <> IDYES then Exit;

  Files := ['config.json', 'state.json', 'state.backup', 'state.history.sqlite3',
    'state.history.sqlite3-wal', 'state.history.sqlite3-shm', 'state.history.sqlite3-journal',
    'templates.json', 'tasks.json', 'server.log', 'server.lock', 'server.ready', 'update.log',
    'update.lock', 'auto-update.enabled', 'update-channel.txt'];
  Failed := GetFileAttributes(Data) and ReparsePoint <> 0;
  if not Failed then
  begin
    for I := 0 to GetArrayLength(Files) - 1 do
    begin
      Target := Data + '\' + Files[I];
      if FileExists(Target) and ((GetFileAttributes(Target) and ReparsePoint <> 0) or not DeleteFile(Target)) then
        Failed := True;
    end;
    RemoveDir(Data);
  end;
  if Failed then MsgBox(FmtMessage(CustomMessage('CleanupFailed'), [Data]), mbError, MB_OK);
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Bin, Path: String;
  Offset: Integer;
begin
  if CurUninstallStep = usPostUninstall then OfferCleanup
  else if (CurUninstallStep = usUninstall) and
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
