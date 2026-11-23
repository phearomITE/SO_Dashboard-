# Registers a SILENT (zero terminal popup) Windows Scheduled Task that runs
# the Hermes 1-Minute Auto-Fix & Deploy Pipeline every 1 minute using pythonw.exe.
# Usage (PowerShell):
#   .\scripts\install_hermes_1min_task.ps1
# To remove:
#   Unregister-ScheduledTask -TaskName "HermesAutoFixPipeline1Min" -Confirm:$false

$TaskName = "HermesAutoFixPipeline1Min"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$ScriptPath = Join-Path $RepoRoot "scripts\hermes_autofix_pipeline.py"

# Prefer real Python 3.x pythonw.exe (windowless) — avoid LibreOffice python.exe!
$Candidates = @(
    "$env:LOCALAPPDATA\Programs\Python\Python312\pythonw.exe",
    "$env:LOCALAPPDATA\Programs\Python\Python313\pythonw.exe",
    "$env:LOCALAPPDATA\Programs\Python\Python311\pythonw.exe",
    (Get-Command pythonw -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue)
) | Where-Object { $_ -and (Test-Path $_) -and ($_ -notmatch "LibreOffice") }

$PythonW = $Candidates | Select-Object -First 1
if (-not $PythonW) {
    throw "Could not find pythonw.exe. Install Python 3.11+ or pass pythonw.exe path."
}

$Action = New-ScheduledTaskAction -Execute $PythonW -Argument "`"$ScriptPath`"" -WorkingDirectory $RepoRoot
$Trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -Hidden

Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Force | Out-Null
Write-Host "✅ Registered SILENT '$TaskName' (zero popup) using $PythonW"
