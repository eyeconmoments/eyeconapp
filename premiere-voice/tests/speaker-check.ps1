# Run on a real PC with its speakers on: how much of what the speakers play still reaches the microphone.
# Plays a few seconds of a computer voice twice, once without and once with the speakers taken out. Nothing is saved.
$ErrorActionPreference = 'Stop'
$source = Get-Content (Join-Path $PSScriptRoot '..\panel\listener\ClearMic.cs') -Raw
$source = $source -replace 'Whisper\.Wave\(new byte\[BytesPerSecond\]\)', 'Silence()' -replace 'const int BytesPerSecond', 'static byte[] Silence() { return System.IO.File.ReadAllBytes(System.IO.Path.Combine(System.IO.Path.GetTempPath(), "eyecon-silence.wav")); } const int BytesPerSecond'
Add-Type -AssemblyName System.Speech
$quiet = New-Object System.Speech.Synthesis.SpeechSynthesizer
$quiet.SetOutputToWaveFile((Join-Path ([IO.Path]::GetTempPath()) 'eyecon-silence.wav'))
$pause = New-Object System.Speech.Synthesis.PromptBuilder
$pause.AppendBreak([TimeSpan]::FromSeconds(1)); $quiet.Speak($pause); $quiet.Dispose()
Add-Type -TypeDefinition $source
# 5 is the same thing with only the background noise reduction.
Add-Type -TypeDefinition ($source -replace 'namespace EyeconVoice', 'namespace Plain' -replace 'Number = 0', 'Number = 5')

function Measure-Loudness($type) {
    $mic = $type::Open()
    if (-not $mic) { return "not available: $($type::Problem)" }
    $voice = New-Object System.Speech.Synthesis.SpeechSynthesizer
    $bytes = New-Object byte[] 32000
    foreach ($i in 1..2) { $mic.Read($bytes, 0, 32000) | Out-Null }
    $voice.SpeakAsync('exposure plus plus, next picture, select all of the pictures, and then batch edit everything, five stars') | Out-Null
    $mic.Read($bytes, 0, 32000) | Out-Null
    $sum = 0.0; $n = 0
    foreach ($i in 1..4) {
        $mic.Read($bytes, 0, 32000) | Out-Null
        for ($k = 0; $k -lt 32000; $k += 8) { $v = [BitConverter]::ToInt16($bytes, $k); $sum += $v * $v; $n++ }
    }
    $voice.SpeakAsyncCancelAll(); $mic.Dispose()
    [Math]::Round([Math]::Sqrt($sum / $n), 1)
}
"Loudness of the speakers in the microphone, as it is: $(Measure-Loudness ([Plain.ClearMic]))"
"Loudness with the speakers taken out: $(Measure-Loudness ([EyeconVoice.ClearMic]))"
