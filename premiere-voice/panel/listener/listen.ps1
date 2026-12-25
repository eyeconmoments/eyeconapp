# Listens on the default microphone for the phrases in -PhraseFile, using Windows' own offline speech
# recognition, and prints one JSON line per event. "KEYS ctrl+d" on stdin presses that shortcut, but only
# while Premiere is the window in front. Quits when stdin closes, so it never outlives the panel.
# With -OutFile, events are added to that file instead, until it is deleted or the -WhileRunning program closes.
# -WaveFile runs recognition on a recording instead (used by the tests).
param(
    [Parameter(Mandatory = $true)][string]$PhraseFile,
    [string]$WaveFile = '',
    [string]$OutFile = '',
    [string]$WhileRunning = ''
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
try {
    Add-Type -AssemblyName System.Speech
    $source = 'Listener.cs', 'Subtitles.cs' | ForEach-Object { Join-Path $PSScriptRoot $_ }
    Add-Type -Path $source -ReferencedAssemblies 'System.Speech', 'System.Core', 'System.Windows.Forms', 'System.Drawing'
} catch {
    $problem = '{"type":"error","message":"Windows speech recognition is not available on this PC."}'
    if ($OutFile) { [IO.File]::AppendAllText($OutFile, "$problem`n") } else { [Console]::Out.WriteLine($problem) }
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
exit [EyeconVoice.Listener]::Run([IO.File]::ReadAllLines($PhraseFile), $WaveFile, $OutFile, $WhileRunning)
