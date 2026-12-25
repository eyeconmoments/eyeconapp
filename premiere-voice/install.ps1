# Installs the Voice Editor panel for the current Windows user. No admin rights needed.
$ErrorActionPreference = 'Stop'
$dest = Join-Path $env:APPDATA 'Adobe\CEP\extensions\com.eyecon.voiceeditor.panel'
if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }
New-Item -ItemType Directory -Force (Split-Path $dest) | Out-Null
Copy-Item (Join-Path $PSScriptRoot 'panel') $dest -Recurse
# Premiere only shows panels that aren't from the Adobe store when this is on (2023 uses CSXS.11).
foreach ($v in 9..15) {
    $key = "HKCU:\Software\Adobe\CSXS.$v"
    if (-not (Test-Path $key)) { New-Item $key -Force | Out-Null }
    Set-ItemProperty $key PlayerDebugMode '1' -Type String
}
try { & "$PSScriptRoot\panel\listener\install-speech.ps1" } catch { Write-Host "The better speech engine could not be downloaded: $($_.Exception.Message)" -ForegroundColor Yellow }
Write-Host ''
Write-Host 'Voice Editor is installed.' -ForegroundColor Green
Write-Host 'Restart Premiere, then open Window > Extensions > Voice Editor.'
