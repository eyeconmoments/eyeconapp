# Listens on the default microphone for the phrases in -PhraseFile, using Windows' own offline speech
# recognition, and prints one JSON line per event. "KEYS ctrl+d" on stdin presses that shortcut, but only
# while Premiere is the window in front. Quits when stdin closes, so it never outlives the panel.
# -WaveFile runs recognition on a recording instead (used by the tests).
param(
    [Parameter(Mandatory = $true)][string]$PhraseFile,
    [string]$WaveFile = ''
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
try {
    Add-Type -AssemblyName System.Speech
    $source = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'Listener.cs'))
    Add-Type -TypeDefinition $source -ReferencedAssemblies 'System.Speech', 'System.Core'
} catch {
    [Console]::Out.WriteLine('{"type":"error","message":"Windows speech recognition is not available on this PC."}')
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
exit [EyeconVoice.Listener]::Run([IO.File]::ReadAllLines($PhraseFile), $WaveFile)
