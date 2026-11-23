# Registers a Windows Scheduled Task that runs the Hermes 1-Minute Auto-Fix & Deploy Pipeline every 1 minute.
# Usage (PowerShell):
#   .\scripts\install_hermes_1min_task.ps1
# To remove:
#   Unregister-ScheduledTask -TaskName "HermesAutoFixPipeline1Min" -Confirm:$false

$TaskName = "HermesAutoFixPipeline1Min"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$PythonExe = (Get-Command python).Source
$ScriptPath = Join-Path $RepoRoot "scripts\hermes_autofix_pipeline.py"

$Action = New-ScheduledTaskAction -Execute $PythonExe -Argument "`"$ScriptPath`"" -WorkingDirectory $RepoRoot
$Trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Force | Out-Null
Write-Host "✅ Registered '$TaskName' to run every 1 minute ($ScriptPath)"
