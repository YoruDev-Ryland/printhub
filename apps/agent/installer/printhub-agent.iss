; The Windows setup for the Printhub agent: printhub-agent-windows-x64-setup.exe.
;
; Built in CI (agent.yml) from the files build:exe puts in apps/agent/dist:
;   iscc /DDistDir=<apps\agent\dist> /DAppVersion=<x.y.z> /O<output dir> printhub-agent.iss
;
; It asks for the hub's address and the agent key, copies the files to %ProgramFiles%\Printhub Agent and runs
; `printhub-agent.exe install` from there, which registers and starts the service (see src/service/windows.ts).
; The key reaches install through the PRINTHUB_AGENT_KEY environment variable, never a command line. Run on a PC
; that already has the agent, it updates it in place and may keep the installed address and key.
;
; Unattended, from an elevated (administrator) shell, which the setup's own process inherits the variable from:
; set PRINTHUB_AGENT_KEY=<pha_…>, then
;   printhub-agent-windows-x64-setup.exe /VERYSILENT /SUPPRESSMSGBOXES /HUB=<url> [/NAME=<display>]
; The key is never a setup argument (setup logs record their command line). On a PC that has the agent, leaving
; out /HUB or the key keeps the installed one.

#ifndef DistDir
  #define DistDir "..\dist"
#endif
#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif

[Setup]
; Keep in step with INSTALLER_UNINSTALL_KEY in src/update/apply.ts.
AppId={{7A0C2F4E-5B8D-4E61-9C3A-2D7F1B6E8A90}
AppName=Printhub Agent
AppVersion={#AppVersion}
AppVerName=Printhub Agent {#AppVersion}
AppPublisher=Printhub
AppPublisherURL=https://github.com/YoruDev-Ryland/printhub
DefaultDirName={commonpf64}\Printhub Agent
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableReadyPage=no
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputBaseFilename=printhub-agent-windows-x64-setup
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
UninstallDisplayName=Printhub Agent
UninstallDisplayIcon={app}\printhub-agent.exe
CloseApplications=yes
RestartApplications=no

[Files]
Source: "{#DistDir}\printhub-agent-windows-x64.exe"; DestDir: "{app}"; DestName: "printhub-agent.exe"; Flags: ignoreversion
Source: "{#DistDir}\go2rtc.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#DistDir}\ffmpeg.exe"; DestDir: "{app}"; Flags: ignoreversion skipifsourcedoesntexist
Source: "{#DistDir}\ffmpeg-LICENSE.txt"; DestDir: "{app}"; Flags: ignoreversion skipifsourcedoesntexist
Source: "{#DistDir}\WinSW-x64.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#DistDir}\WinSW-LICENSE.txt"; DestDir: "{app}"; Flags: ignoreversion

[UninstallRun]
; Stops and removes the service, its files and its config (with the key).
Filename: "{app}\printhub-agent.exe"; Parameters: "uninstall --purge"; Flags: runhidden waituntilterminated; RunOnceId: "RemoveService"

[Code]
function SetEnvironmentVariable(lpName: string; lpValue: string): BOOL;
  external 'SetEnvironmentVariableW@kernel32.dll stdcall';

var
  ConnPage: TInputQueryWizardPage;
  InstallFailed: Boolean;

function ConfigFile(): string;
begin
  Result := ExpandConstant('{commonappdata}\Printhub Agent\agent.json');
end;

function HasConfig(): Boolean;
begin
  Result := FileExists(ConfigFile());
end;

procedure InitializeWizard();
begin
  ConnPage := CreateInputQueryPage(wpWelcome,
    'Connect to Printhub',
    'Which Printhub should this PC''s printers show up in?',
    'Copy both from Printhub: Settings > Agents > Add agent (the key is shown once).');
  ConnPage.Add('Printhub address (for example https://printhub.example.com):', False);
  ConnPage.Add('Agent key (starts with pha_):', True);
  ConnPage.Values[0] := ExpandConstant('{param:HUB|}');
  if HasConfig() then
    ConnPage.SubCaptionLabel.Caption := 'This PC already has the agent. Leave a box empty to keep what it uses now.';
end;

{ No characters cmd.exe would treat specially in the install command line. }
function CmdSafe(const S: string): Boolean;
begin
  Result := (Pos('"', S) = 0) and (Pos('%', S) = 0) and (Pos('^', S) = 0) and (Pos('&', S) = 0)
    and (Pos('|', S) = 0) and (Pos('<', S) = 0) and (Pos('>', S) = 0) and (Pos('!', S) = 0);
end;

function ValidHub(const S: string): Boolean;
begin
  Result := ((Pos('http://', Lowercase(S)) = 1) or (Pos('https://', Lowercase(S)) = 1))
    and (Pos(' ', S) = 0) and CmdSafe(S) and (Length(S) > 8);
end;

function ValidKey(const S: string): Boolean;
begin
  Result := (Pos('pha_', S) = 1) and (Length(S) = 47);
end;

function CheckConnection(const Hub, Key: string; var Why: string): Boolean;
begin
  Result := False;
  if (Hub = '') and not HasConfig() then
    Why := 'Enter the Printhub address.'
  else if (Hub <> '') and not ValidHub(Hub) then
    Why := 'The Printhub address must start with http:// or https:// (no spaces, quotes or % ^ & | < > !).'
  else if (Key = '') and not HasConfig() and (GetEnv('PRINTHUB_AGENT_KEY') = '') then
    Why := 'Enter the agent key.'
  else if (Key <> '') and not ValidKey(Key) then
    Why := 'That is not an agent key: it starts with pha_ and is 47 characters long.'
  else
    Result := True;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  Why: string;
begin
  Result := True;
  if CurPageID = ConnPage.ID then
  begin
    ConnPage.Values[0] := Trim(ConnPage.Values[0]);
    ConnPage.Values[1] := Trim(ConnPage.Values[1]);
    Result := CheckConnection(ConnPage.Values[0], ConnPage.Values[1], Why);
    if not Result then
      SuppressibleMsgBox(Why, mbError, MB_OK, IDOK);
  end;
end;

{ Unattended (/SILENT, /VERYSILENT) nobody can answer the page above, so check its values here and stop
  with exit code 1 instead of waiting on a dialog. The key comes from PRINTHUB_AGENT_KEY. }
function InitializeSetup(): Boolean;
var
  Why: string;
begin
  Result := True;
  if not WizardSilent() then
    exit;
  Result := CheckConnection(Trim(ExpandConstant('{param:HUB|}')), '', Why);
  if not Result then
  begin
    Log('Setup cannot continue: ' + Why + ' (unattended, pass /HUB= and set PRINTHUB_AGENT_KEY)');
    SuppressibleMsgBox(Why, mbError, MB_OK, IDOK);
  end;
end;

{ An update: stop the running service so its files can be replaced. }
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Code: Integer;
  Wrapper: string;
begin
  Result := '';
  Wrapper := ExpandConstant('{app}\PrinthubAgent.exe');
  if FileExists(Wrapper) then
    Exec(Wrapper, 'stopwait', '', SW_HIDE, ewWaitUntilTerminated, Code);
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Code: Integer;
  Args, LogFile, Output: string;
  Text: AnsiString;
begin
  if CurStep <> ssPostInstall then
    exit;
  { --no-prompt: install must never wait for an answer on this hidden console. }
  Args := 'install --no-prompt';
  if (ConnPage.Values[0] <> '') and ValidHub(ConnPage.Values[0]) then
    Args := Args + ' --hub "' + ConnPage.Values[0] + '"'
  else if ConnPage.Values[0] <> '' then
    Log('Ignoring /HUB: it must start with http:// or https:// and hold no spaces, quotes or % ^ & | < > !');
  if (ExpandConstant('{param:NAME|}') <> '') and CmdSafe(ExpandConstant('{param:NAME|}')) then
    Args := Args + ' --name "' + ExpandConstant('{param:NAME|}') + '"'
  else if ExpandConstant('{param:NAME|}') <> '' then
    Log('Ignoring /NAME: it holds characters cmd.exe would act on (" % ^ & | < > !)');
  { The key goes to install through the environment, never on a command line. Unattended, it is already there. }
  if ConnPage.Values[1] <> '' then
    SetEnvironmentVariable('PRINTHUB_AGENT_KEY', ConnPage.Values[1]);
  LogFile := ExpandConstant('{tmp}\install.log');
  WizardForm.StatusLabel.Caption := 'Starting the Printhub agent service...';
  Exec(ExpandConstant('{cmd}'), '/C ""' + ExpandConstant('{app}\printhub-agent.exe') + '" ' + Args + ' < NUL > "' + LogFile + '" 2>&1"',
    ExpandConstant('{app}'), SW_HIDE, ewWaitUntilTerminated, Code);
  if ConnPage.Values[1] <> '' then
    SetEnvironmentVariable('PRINTHUB_AGENT_KEY', '');
  if LoadStringFromFile(LogFile, Text) then
    Output := String(Text)
  else
    Output := '';
  Log(Output);
  if Code <> 0 then
  begin
    InstallFailed := True;
    SuppressibleMsgBox('The agent service could not be set up (exit ' + IntToStr(Code) + '):' + #13#10#13#10 + Output,
      mbError, MB_OK, IDOK);
  end;
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  if (CurPageID = wpFinished) and InstallFailed then
    WizardForm.FinishedLabel.Caption :=
      'The files are in place, but the agent service did not start. Run this setup again after fixing what the message said.'
  else if CurPageID = wpFinished then
    WizardForm.FinishedLabel.Caption :=
      'The Printhub agent is installed and runs as a Windows service, also after a restart.' + #13#10#13#10 +
      'It shows as connected on Printhub''s Agents page within a few seconds. From now on Printhub can update it for you.';
end;
