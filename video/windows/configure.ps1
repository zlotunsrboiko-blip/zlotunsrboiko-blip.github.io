# Requires existing, authorized credentials. No secrets written unencrypted or on argv.
param([switch]$Start)
$ErrorActionPreference='Stop'
$root=(Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$state=Join-Path $env:LOCALAPPDATA 'ZlotunVideoWorkerState'
New-Item -ItemType Directory -Force -Path $state | Out-Null
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
# Only the current owner and SYSTEM can read the DPAPI state.
icacls $state /inheritance:r /grant:r "*${sid}:(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' | Out-Null
$python=(Get-Command python.exe -ErrorAction SilentlyContinue).Source
if(-not $python -or $python -like '*WindowsApps*') {
    $python=(Get-ChildItem (Join-Path $env:LOCALAPPDATA 'Python') -Filter python.exe -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1).FullName
}
if(-not $python -or -not (Test-Path $python)) {throw 'Python 3 must be installed first.'}
$env:PATH=[Environment]::GetEnvironmentVariable('PATH','User')+';'+$env:PATH
if(-not (Get-Command ffmpeg.exe -ErrorAction SilentlyContinue) -or -not (Get-Command ffprobe.exe -ErrorAction SilentlyContinue)){throw 'FFmpeg and ffprobe must be installed first.'}
$renderer=Read-Host 'Existing Cloudflare VIDEO_RENDERER_SECRET' -AsSecureString
$bot=Read-Host 'Existing @ZlotunVideoStudioBot token' -AsSecureString
function Plain([Security.SecureString]$value){$b=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($value);try{[Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)}finally{[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b)}}
$env:VIDEO_RENDERER_SECRET=Plain $renderer
$env:VIDEO_BOT_TOKEN=Plain $bot
try{
  Push-Location (Join-Path $root 'video')
  try { & $python telegram_poller.py check; if($LASTEXITCODE -ne 0){throw 'Credentials were not verified; no task was scheduled.'} } finally {Pop-Location}
  # DPAPI default encryption binds these values to this Windows user and computer.
  $renderer | ConvertFrom-SecureString | Set-Content -LiteralPath (Join-Path $state 'renderer.dpapi') -Encoding ascii
  $bot | ConvertFrom-SecureString | Set-Content -LiteralPath (Join-Path $state 'bot.dpapi') -Encoding ascii
  @{python=$python;root=$root} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $state 'worker.json') -Encoding utf8
}finally{Remove-Item Env:VIDEO_RENDERER_SECRET,Env:VIDEO_BOT_TOKEN -ErrorAction SilentlyContinue}
$ps=Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$runner=Join-Path $PSScriptRoot 'run.ps1'
$action=New-ScheduledTaskAction -Execute $ps -Argument ('-NoProfile -NonInteractive -WindowStyle Hidden -File "'+$runner+'"')
$me=[Security.Principal.WindowsIdentity]::GetCurrent().Name
$trigger=New-ScheduledTaskTrigger -AtLogOn -User $me
$principal=New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
$settings=New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName 'ZlotunVideoWorker' -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
if($Start){Start-ScheduledTask -TaskName 'ZlotunVideoWorker'}
Write-Output 'Verified and configured ZlotunVideoWorker. No Buffer publication is triggered by this setup.'
