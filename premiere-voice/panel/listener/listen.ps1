# Listens on the default microphone for the phrases in -PhraseFile and
# prints one JSON line per event. What the speakers play is taken out first. "KEYS ctrl+d" on stdin presses that shortcut, but only
# while Premiere is the window in front. Quits when stdin closes, so it never outlives the panel.
# Windows splits speech into phrases and Google's Gemini hears each one. Without a key or internet, Windows' own
# recognition catches clear commands and Whisper, if installed, decides the rest. Speech counts only while the -App program is in front.
# With -OutFile, events are added to that file instead, until it is deleted or -App closes.
# -Paused starts with the microphone off, waiting for a click on the floating button.
# -Check says which speech engine is in use and how quick it is.
# -WaveFile runs recognition on a recording instead (used by the tests).
param(
    [Parameter(Mandatory = $true)][string]$PhraseFile,
    [string]$WaveFile = '',
    [string]$OutFile = '',
    [string]$App = 'Adobe Premiere Pro',
    [switch]$Paused,
    [switch]$Check
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
try {
    Add-Type -AssemblyName System.Speech
    $source = 'Listener.cs', 'Subtitles.cs', 'Whisper.cs', 'ClearMic.cs', 'Assistant.cs', 'LiveEar.cs', 'Editor.cs' | ForEach-Object { Join-Path $PSScriptRoot $_ }
    Add-Type -Path $source -ReferencedAssemblies 'System.Speech', 'System.Core', 'System.Windows.Forms', 'System.Drawing', 'System.Net.Http', 'System.Web.Extensions'
} catch {
    $problem = '{"type":"error","message":"Windows speech recognition is not available on this PC."}'
    if ($OutFile) { [IO.File]::AppendAllText($OutFile, "$problem`n") } else { [Console]::Out.WriteLine($problem) }
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
if ($Check) { exit [EyeconVoice.Listener]::Check([IO.File]::ReadAllLines($PhraseFile)) }
exit [EyeconVoice.Listener]::Run([IO.File]::ReadAllLines($PhraseFile), $WaveFile, $OutFile, $App, [bool]$Paused)
