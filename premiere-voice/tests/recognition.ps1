# Speaks phrases with a Windows voice and checks what the listener hears.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$root = Split-Path $PSScriptRoot
$tmp = Join-Path ([IO.Path]::GetTempPath()) 'voice-test'
New-Item -ItemType Directory -Force $tmp | Out-Null
$phraseFile = Join-Path $tmp 'phrases.txt'
$commandsJs = (Join-Path $root 'panel/js/commands.js') -replace '\\', '/'
$phrases = node -e "process.stdout.write(require('$commandsJs').phrases(false).filter(p => !p.startsWith('premiere ')).join('\n'))"
[IO.File]::WriteAllLines($phraseFile, $phrases)

"Whisper installed: $(Test-Path "$env:LOCALAPPDATA\EyeconVoice\whisper\model.bin")"
$recognizers = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()
"Recognisers: $($recognizers | ForEach-Object { $_.Culture.Name })"

function Hear([string[]]$sentences, [string]$listenFor = $phraseFile) {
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
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'panel/listener/listen.ps1') -PhraseFile $listenFor -WaveFile $wav
    Write-Host "$($sentences.Count) phrases took $([int]$clock.Elapsed.TotalSeconds)s"
    if ($LASTEXITCODE -ne 0) { throw "listener failed ($LASTEXITCODE): $out" }
    return @($out | ForEach-Object { $_ | ConvertFrom-Json } | Where-Object { $_.type -ne 'level' })
}

$heard = @(Hear $phrases | Where-Object { $_.type -eq 'heard' })
$sure = @($heard | ForEach-Object { $_.text })
$missed = @($phrases | Where-Object { $sure -notcontains $_ })
"Recognised $($phrases.Count - $missed.Count) of $($phrases.Count). Missed: $($missed -join ', ')"
$wrong = @($sure | Where-Object { $phrases -notcontains $_ })
$chat = Hear @('So today I want to talk about our wedding packages', 'The weather was lovely and everyone had a great time',
    'You can book us for next summer', 'I really liked the flowers on the table', 'Hang on a second', 'What time is it',
    'I will call them back tomorrow', 'Can you pass me that please', 'Yeah that looks good', 'Turn the lights up in here')
"Unsure, so ignored: $(($chat | Where-Object { $_.type -eq 'unsure' } | ForEach-Object { "$($_.text) $($_.confidence)" }) -join ', ')"
$mistaken = @($chat | Where-Object { $_.type -ne 'unsure' })
$spoken = @('Premiere, split here and move it up thirty percent, then make it a bit bigger',
    'Premiere, cut out the next two seconds and close the gap',
    'Premiere, turn the music down by six decibels and put a marker at ten seconds')
$sentences = @(Hear $spoken | Where-Object { $_.type -eq 'sentence' })
"Whole sentences caught: $($sentences.Count) of $($spoken.Count), seconds of sound: $(($sentences | ForEach-Object { [math]::Round([Convert]::FromBase64String($_.audio).Length / 32000, 1) }) -join ', ')"
"Ordinary talking set off $($mistaken.Count) commands: $(($mistaken | ForEach-Object { $_.text }) -join ', ')"
if ($sentences.Count -ne $spoken.Count) { throw 'whole sentences were missed or broken up' }
foreach ($s in $sentences) {
    if ([Text.Encoding]::ASCII.GetString([Convert]::FromBase64String($s.audio), 0, 4) -ne 'RIFF') { throw 'the recording is not a wav file' }
}
if ($sure -notcontains 'split here move up') { throw 'did not recognise "split here move up"' }
if ($missed.Count -gt $phrases.Count * 0.15) { throw 'too many phrases missed' }
if ($mistaken.Count -gt 0) { throw 'ordinary talking set off commands' }

# Lightroom
$lightroom = Join-Path (Split-Path $root) 'lightroom-voice/EyeconVoice.lrplugin/phrases.txt'
$say = @([IO.File]::ReadAllLines($lightroom) | Where-Object { $_ -and $_ -notmatch '\*' })
$repeats = @('up', 'down', 'up up', 'up up up', 'up up up up up', 'down down down down', 'plus plus plus', 'minus', 'next', 'previous', 'next next next')
$all = @(Hear ($say + $repeats) $lightroom)
$got = @($all | Where-Object { $_.type -eq 'heard' } | ForEach-Object { $_.text })
"Heard as something else: $(($all | Where-Object { $_.type -in 'other', 'unsure' } | ForEach-Object { "$($_.text) [$($_.windows)$($_.confidence)]" }) -join ', ')"
$missed = @(($say + $repeats) | Where-Object { $got -notcontains $_ })
"Lightroom: recognised $($say.Count + $repeats.Count - $missed.Count) of $($say.Count + $repeats.Count). Missed: $($missed -join ', ')"
"Heard for up and down: $(($got | Where-Object { $_ -match '^(up|down|plus|minus|next)' }) -join ' / ')"
$chat = @(Hear @('Hang on a second', 'What time is it', 'I will call them back tomorrow', 'Can you pass me that please',
    'Yeah that looks good', 'The bride looks lovely in this one', 'Turn the lights up in here',
    'She said the exposure was fine', 'Who is next in the queue', 'I need five minutes', 'Reset the router please',
    'Can you copy that to the other computer', 'What are the highlights of the day', 'Is that the same one again') $lightroom)
"Unsure, so ignored: $(($chat | Where-Object { $_.type -eq 'unsure' } | ForEach-Object { "$($_.text) $($_.confidence)" }) -join ', ')"
$chat = @($chat | Where-Object { $_.type -ne 'unsure' })
"Ordinary talking set off $($chat.Count) Lightroom commands: $(($chat | ForEach-Object { "$($_.text) $($_.confidence)" }) -join ', ')"
if ($chat.Count -gt 0) { throw 'ordinary talking set off Lightroom commands' }
if ($missed.Count -gt 6) { throw 'too many Lightroom phrases missed' }

# Listening to a live microphone isn't possible on the test machine, so just check the helper starts,
# reports into the file and gives up cleanly.
$out = Join-Path $tmp 'events.txt'
[IO.File]::WriteAllText($out, '')
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'panel/listener/listen.ps1') -PhraseFile $lightroom -OutFile $out -Paused -App no-such-program
$events = if (Test-Path $out) { [IO.File]::ReadAllText($out) } else { 'finished and tidied up' }
"Helper file: $events"
if (Get-Process whisper-server -ErrorAction SilentlyContinue) { throw 'the speech engine was left running' }
if ($events -notmatch '"type":"error"|tidied') { throw 'the helper did not write to its file' }
exit 0
