$ErrorActionPreference='Stop'
$state=Join-Path $env:LOCALAPPDATA 'ZlotunVideoWorkerState'
$settings=Get-Content -LiteralPath (Join-Path $state 'worker.json') -Raw | ConvertFrom-Json
function Decode($path){$secure=Get-Content -LiteralPath $path -Raw | ConvertTo-SecureString;$b=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure);try{[Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)}finally{[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b)}}
$env:VIDEO_RENDERER_SECRET=Decode (Join-Path $state 'renderer.dpapi')
$env:VIDEO_BOT_TOKEN=Decode (Join-Path $state 'bot.dpapi')
$env:VIDEO_WORK_ROOT=Join-Path $state 'jobs'
$env:PATH=[Environment]::GetEnvironmentVariable('PATH','User')+';'+$env:PATH
$video=Join-Path $settings.root 'video'
$children=@{}
function Launch($mode){
  $stdout=Join-Path $state ($mode+'.log');$stderr=Join-Path $state ($mode+'.error.log')
  Start-Process -FilePath $settings.python -ArgumentList @('telegram_poller.py',$mode) -WorkingDirectory $video -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru
}
try{
  while($true){
    foreach($mode in @('renderer','auto-bridge')){if(-not $children.ContainsKey($mode) -or $children[$mode].HasExited){$children[$mode]=Launch $mode}}
    Start-Sleep -Seconds 10
  }
}finally{
  foreach($p in $children.Values){if($p -and -not $p.HasExited){Stop-Process -Id $p.Id -ErrorAction SilentlyContinue}}
  Remove-Item Env:VIDEO_RENDERER_SECRET,Env:VIDEO_BOT_TOKEN -ErrorAction SilentlyContinue
}
