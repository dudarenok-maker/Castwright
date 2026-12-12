param([string]$Tag='run1')
$ErrorActionPreference='Stop'
$S='C:\Users\<user>\AppData\Local\Temp\claude\s\475792502168\scratchpad\m4a'
$wt='C:\Claude\Projects\wt-onbox-m4a-rerun'
$Ws='C:\Claude\Projects\castwright-workspace-m4a-rerun'
$env:WORKSPACE_DIR=$Ws
$env:USER_SETTINGS_FILE="$Ws\user-settings.json"
if ($env:WORKSPACE_DIR -ne 'C:\Claude\Projects\castwright-workspace-m4a-rerun') { throw 'WORKSPACE_DIR wrong' }
if ($env:USER_SETTINGS_FILE -ne 'C:\Claude\Projects\castwright-workspace-m4a-rerun\user-settings.json' -or -not (Test-Path $env:USER_SETTINGS_FILE)) { throw 'USER_SETTINGS_FILE not scratch' }
Write-Output "ASSERT OK USER_SETTINGS_FILE=$env:USER_SETTINGS_FILE WORKSPACE_DIR=$env:WORKSPACE_DIR"
$env:PORT='8160'; $env:LOCAL_TTS_PORT='9160'; $env:VITE_PORT='5243'; $env:VITE_API_PORT='8160'
$env:BROWSER='none'
$env:CUDA_VISIBLE_DEVICES='1'
$env:COQUI_IDLE_TTL='3600'; $env:COQUI_TOS_AGREED='1'
$node=(Get-Command node).Source
$srv=Start-Process -FilePath $node -ArgumentList "$wt\scripts\dev-server.mjs" -WorkingDirectory "$wt\server" -RedirectStandardOutput "$S\logs\$Tag-server.log" -RedirectStandardError "$S\logs\$Tag-server.err.log" -WindowStyle Hidden -PassThru
$web=Start-Process -FilePath $node -ArgumentList "$wt\node_modules\vite\bin\vite.js --port 5243 --strictPort" -WorkingDirectory $wt -RedirectStandardOutput "$S\logs\$Tag-vite.log" -RedirectStandardError "$S\logs\$Tag-vite.err.log" -WindowStyle Hidden -PassThru
"server_pid=$($srv.Id) vite_pid=$($web.Id)"
"$($srv.Id),$($web.Id)" | Set-Content "$S\pids-$Tag.txt"
