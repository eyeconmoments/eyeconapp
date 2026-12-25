# Speaks phrases with a Windows voice and checks what the listener hears.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$root = Split-Path $PSScriptRoot
$tmp = Join-Path ([IO.Path]::GetTempPath()) 'voice-test'
New-Item -ItemType Directory -Force $tmp | Out-Null
$phraseFile = Join-Path $tmp 'phrases.txt'
$commandsJs = (Join-Path $root 'panel/js/commands.js') -replace '\\', '/'
$phrases = node -e "process.stdout.write(require('$commandsJs').phrases(false).join('\n'))"
[IO.File]::WriteAllLines($phraseFile, $phrases)

$recognizers = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()
"Recognisers: $($recognizers | ForEach-Object { $_.Culture.Name })"

function Hear([string[]]$sentences) {
    $wav = Join-Path $tmp 'speech.wav'
    $voice = New-Object System.Speech.Synthesis.SpeechSynthesizer
    $voice.SetOutputToWaveFile($wav)
    foreach ($s in $sentences) {
        $p = New-Object System.Speech.Synthesis.PromptBuilder
        $p.AppendText($s)
        $p.AppendBreak([TimeSpan]::FromSeconds(1.2))
        $voice.Speak($p)
    }
    $voice.Dispose()
    $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'panel/listener/listen.ps1') -PhraseFile $phraseFile -WaveFile $wav
    if ($LASTEXITCODE -ne 0) { throw "listener failed ($LASTEXITCODE): $out" }
    return @($out | ForEach-Object { $_ | ConvertFrom-Json } | Where-Object { $_.type -eq 'heard' })
}

$heard = Hear $phrases
$sure = @($heard | Where-Object { $_.confidence -ge 0.6 } | ForEach-Object { $_.text })
$missed = @($phrases | Where-Object { $sure -notcontains $_ })
"Recognised $($phrases.Count - $missed.Count) of $($phrases.Count). Missed: $($missed -join ', ')"
$wrong = @($sure | Where-Object { $phrases -notcontains $_ })
$chat = Hear @('So today I want to talk about our wedding packages', 'The weather was lovely and everyone had a great time',
    'You can book us for next summer', 'I really liked the flowers on the table')
$mistaken = @($chat | Where-Object { $_.confidence -ge 0.6 })
"Ordinary talking set off $($mistaken.Count) commands: $(($mistaken | ForEach-Object { $_.text }) -join ', ')"
if ($sure -notcontains 'split here move up') { throw 'did not recognise "split here move up"' }
if ($missed.Count -gt $phrases.Count * 0.15) { throw 'too many phrases missed' }
if ($mistaken.Count -gt 0) { throw 'ordinary talking set off commands' }
