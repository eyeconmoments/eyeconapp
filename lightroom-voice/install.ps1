# Installs Voice Control for Lightroom Classic for the current Windows user. No admin rights needed.
$ErrorActionPreference = 'Stop'
# The listening helper is shared with the Premiere panel; a packaged copy has it next to this script.
$listener = @("$PSScriptRoot\listener", "$PSScriptRoot\..\premiere-voice\panel\listener") | Where-Object { Test-Path $_ } | Select-Object -First 1
$dest = Join-Path $env:APPDATA 'Adobe\Lightroom\Modules\EyeconVoice.lrplugin'
if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }
New-Item -ItemType Directory -Force (Split-Path $dest) | Out-Null
Copy-Item (Join-Path $PSScriptRoot 'EyeconVoice.lrplugin') $dest -Recurse
Copy-Item (Join-Path $listener '*') $dest
try { & "$listener\install-speech.ps1" } catch { Write-Host "The better speech engine could not be downloaded: $($_.Exception.Message)" -ForegroundColor Yellow }
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$dest\listen.ps1" -PhraseFile "$dest\phrases.txt" -Check
Write-Host ''
Write-Host 'Voice Control for Lightroom Classic is installed.' -ForegroundColor Green
Write-Host 'Restart Lightroom, then click the floating Start listening button.'
