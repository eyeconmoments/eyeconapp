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
$mistaken = @($chat | Where-Object { $_.type -ne 'unsure' -and $_.type -ne 'sentence' })
# "Turn the lights up in here" does start like a request, so it goes to Gemini, which answers with no steps.
$asked = @($chat | Where-Object { $_.type -eq 'sentence' }).Count
"Ordinary talking taken for a request: $asked (1 is expected)"
if ($asked -gt 1) { throw 'ordinary talking was taken for requests' }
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

# Looser requests: which talk counts as one, and only commands we know can come back.
$listenerDir = Join-Path $root 'panel/listener'
Add-Type -Path ('Listener.cs', 'Subtitles.cs', 'Whisper.cs', 'ClearMic.cs', 'Assistant.cs', 'LiveEar.cs', 'Editor.cs' | ForEach-Object { Join-Path $listenerDir $_ }) -ReferencedAssemblies System.Speech, System.Core, System.Windows.Forms, System.Drawing, System.Net.Http, System.Web.Extensions
foreach ($t in 'Move this video up so I can put something at the bottom of it.', 'Can you make these a bit warmer?', 'So, um, get rid of the blurry ones', "I'd like to brighten all of them please") {
    if (-not [EyeconVoice.Listener]::IsRequest($t)) { throw "not seen as a request: $t" }
}
foreach ($t in 'So today I want to talk about our wedding packages', 'You can book us for next summer', 'The weather was lovely', 'Can you pass me that please', 'Turn it', 'She said the exposure was fine') {
    if ([EyeconVoice.Listener]::IsRequest($t)) { throw "wrongly seen as a request: $t" }
}
$allowed = [regex]'^(quick edit|temperature|(plus)( plus)*|stop listening)$'
# The AI editor's answers become steps for the plugin, and anything odd is refused.
$plan = [EyeconVoice.Editor]::ReadPlan('{"for_you":true,"say":"Done","question":"","steps":[{"do":"command","command":"Quick edit"},{"do":"adjust","on":"selected","settings":[{"name":"Exposure","how":"change","value":-0.3},{"name":"Contrast","how":"set","value":12}]},{"do":"select","which":"rated","count":4},{"do":"edit_each","goal":"warm \"glow\""}]}', $allowed)
$got = $plan.Steps -join ' | '
if ($got -ne 'command quick edit | adjust selected Exposure-0.3 Contrast=12 | select rated 4 | edit_each warm glow') { throw "steps read wrongly: $got" }
foreach ($t in 'fix that one', 'Make this picture warmer') { if (-not [EyeconVoice.Editor]::JustOne($t)) { throw "not seen as one picture: $t" } }
foreach ($t in 'edit these pictures', 'make them all look like that one', 'copy this one to the others') { if ([EyeconVoice.Editor]::JustOne($t)) { throw "seen as one picture: $t" } }
$got = ('edit_each fix it', 'adjust selected Exposure+0.3', 'select rated 4' | ForEach-Object { [EyeconVoice.Editor]::OnlyInFront($_) }) -join ' | '
if ($got -ne 'edit_one fix it | adjust current Exposure+0.3 | select rated 4') { throw "not kept to one picture: $got" }
if ([EyeconVoice.Editor]::ReadPlan('{"for_you":true,"steps":[],"say":"","question":"Which one?"}', $allowed).Question -ne 'Which one?') { throw 'the question was lost' }
if ([EyeconVoice.Editor]::ReadPlan('{"for_you":false,"steps":[{"do":"go_to","count":2}]}', $allowed).Steps.Count) { throw 'acted on talk that was not for it' }
foreach ($bad in '{"steps":[{"do":"command","command":"format disk"}]}', '{"steps":[{"do":"command","command":"stop listening"}]}', '{"steps":[{"do":"adjust","on":"current","settings":[{"name":"x\";","how":"set","value":1}]}]}', '{"steps":[{"do":"delete"}]}', '{"steps":[]}', 'nonsense') {
    $refused = $false
    try { [EyeconVoice.Editor]::ReadPlan($bad, $allowed) | Out-Null } catch { $refused = $_.Exception.InnerException -is [EyeconVoice.Assistant+Problem] }
    if (-not $refused) { throw "should have been refused: $bad" }
}
$verdicts = [EyeconVoice.Assistant]::ReadVerdicts('{"pictures":[{"number":3,"verdict":"reject"},{"number":1,"verdict":"pick"}]}', 4) -join ' '
if ($verdicts -ne '1 0 -1 0') { throw "verdicts read wrongly: $verdicts" }
# The real address with a made-up key: shows the request gets there and how a refusal looks.
$keyFile = Join-Path $env:APPDATA 'EyeconVoiceEditor\gemini-key.txt'
if (-not (Test-Path $keyFile)) {
    New-Item -ItemType Directory -Force (Split-Path $keyFile) | Out-Null
    [IO.File]::WriteAllText($keyFile, 'made-up-key')
    $dot = Join-Path $tmp 'dot.jpg'
    Add-Type -AssemblyName System.Drawing
    $b = New-Object Drawing.Bitmap 8, 8; $b.Save($dot, [Drawing.Imaging.ImageFormat]::Jpeg); $b.Dispose()
    $noise = [byte[]](,0 * 3200)
    foreach ($call in { [EyeconVoice.Assistant]::Listen($noise, @('temperature')) }, { [EyeconVoice.Assistant]::Cull(@($dot)) }, { [EyeconVoice.Editor]::Think('make it warmer', 'Screen: develop', $null, @('temperature'), $allowed) }) {
        try { & $call; throw 'a made-up key was accepted' } catch { "Gemini with a made-up key: $($_.Exception.InnerException.Message)"; if ("$($_.Exception.InnerException.Message)" -notmatch 'accept the key') { throw } }
    }
    # A stand-in for Google, to see what is done with its answers.
    $standIn = Start-Process node (Join-Path $PSScriptRoot 'stand-in.js') -PassThru -WindowStyle Hidden
    Start-Sleep 2
    $wav = Join-Path $tmp 'google.wav'
    $voice = New-Object System.Speech.Synthesis.SpeechSynthesizer
    $voice.SetOutputToWaveFile($wav, (New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo 16000, Sixteen, Mono))
    foreach ($s in 'Separate the wheat from the chaff', 'Everything is rather chilly', 'Until tomorrow then') { $p = New-Object System.Speech.Synthesis.PromptBuilder; $p.AppendText($s); $p.AppendBreak([TimeSpan]::FromSeconds(1.5)); $voice.Speak($p) }
    $voice.Dispose()
    $list = [string[]]('cull these pictures', 'cull these photos', 'exposure', 'highlights', 'select next five', 'select next nine', 'up|down*10')
    $console = [Console]::Out
    [EyeconVoice.LiveEar]::Server = 'ws://127.0.0.1:18999'
    $printed = New-Object IO.StringWriter
    [Console]::SetOut($printed)
    try { [EyeconVoice.Listener]::CheckLive([byte[]](,40 * 64000), $list) } finally { [Console]::SetOut($console) }
    "$printed"
    # Google's answers must not slip to the next phrase, even after one was acted on early.
    if (([regex]::Matches("$printed", 'heard "Cull these images\.?" in') | Measure-Object).Count -ne 8) { throw 'phrases sent while speaking were not heard properly' }
    # Writing of the model's own is neither shown nor acted on, and that line isn't used again.
    foreach ($t in ('**The "How":** Explain how to', 5), ('Here is a summary of the things you may want to change in it', 1)) { if (-not [EyeconVoice.LiveEar]::MadeUp($t[0], $t[1])) { throw "taken for speech: $($t[0])" } }
    foreach ($t in ('up up up up up up up up up up', 1.5), ('Select the first three photos. Next image.', 2), ('+3 times', 0.8), ("Can you make these a bit warmer, and bring the highlights down?", 3)) { if ([EyeconVoice.LiveEar]::MadeUp($t[0], $t[1])) { throw "taken for made up: $($t[0])" } }
    $line = [EyeconVoice.LiveEar]::Open('test', [string[]]('made up'), 3000)
    $line.Begin()
    $line.Sound((New-Object byte[] 64000), 0, 64000)
    $heard = $line.End(3000, 2000, [Func[string, bool]] { param($soFar) $true })
    if ($heard -or $line.Usable -or [EyeconVoice.LiveEar]::Trouble -ne [EyeconVoice.LiveEar]::MadeUpText) { throw "made up text got through: $heard" }
    $line.Dispose()
    [EyeconVoice.Assistant]::Server = 'http://127.0.0.1:18999'
    # The same three phrases in Lightroom: a command, a request for the AI, and nothing.
    [EyeconVoice.LiveEar]::Server = 'ws://127.0.0.1:18999'
    $file = Join-Path $tmp 'lightroom.txt'
    [IO.File]::WriteAllText($file, '')
    [EyeconVoice.Listener]::Run($list, $wav, $file, 'none', $false) | Out-Null
    $events = @([IO.File]::ReadAllLines($file) | ForEach-Object { $_ | ConvertFrom-Json })
    $summary = ($events | Where-Object { $_.type -in 'heard', 'look', 'step' } | ForEach-Object { "$($_.type) $($_.text)".Trim() }) -join ', '
    "Lightroom: $summary"
    if ($summary -ne 'heard cull these pictures, look, step adjust current Temperature+300 Exposure=-0.25') { throw "the AI editor did not get through: $([IO.File]::ReadAllText($file))" }
    foreach ($server in '127.0.0.1:18999', '127.0.0.1:18998') {
        $said = New-Object IO.StringWriter
        [EyeconVoice.Assistant]::Server = "http://$server"
        [EyeconVoice.LiveEar]::Server = "ws://$server"
        [Console]::SetOut($said)
        try { [EyeconVoice.Listener]::Run($list, $wav, '', 'none', $false) | Out-Null } finally { [Console]::SetOut($console) }
        $events = @($said.ToString() -split "`n" | Where-Object { $_.Trim() } | ForEach-Object { $_ | ConvertFrom-Json })
        $summary = ($events | ForEach-Object { "$($_.type) $($_.text)".Trim() }) -join ', '
        "With answers from ${server}: $summary (open line: $([EyeconVoice.LiveEar]::Trouble))"
        if ($server -match '18999' -and [EyeconVoice.LiveEar]::Trouble) { throw 'the open line broke' }
        if ($server -match '18999' -and $summary -ne 'heard cull these pictures, sentence Make it a bit warmer.') { throw 'the answers were not acted on properly' }
        if ($server -match '18998' -and $summary) { throw 'something was made up with no internet' }
    }
    [EyeconVoice.Assistant]::Server = 'http://127.0.0.1:18999'
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $got = [EyeconVoice.Editor]::Think('make it warmer', 'Screen: develop', $null, @('temperature'), $allowed).Steps -join ','
    "With the better model busy: $got after $($clock.ElapsedMilliseconds) ms"
    if ($got -ne 'adjust current Temperature+300 Exposure=-0.25' -or $clock.ElapsedMilliseconds -gt 3000) { throw 'the other model did not step in' }
    $standIn | Stop-Process
    Remove-Item $keyFile
    [EyeconVoice.Listener]::Run([string[]]('next|previous*10', 'select first three', 'select next ten', 'exposure', 'plus|minus*10', 'cull these pictures'), $wav, '', 'none', $false) | Out-Null
    foreach ($pair in ('Next image.', 'next'), ('Select the first three photos. Next image.', 'select first three,next'), ('Sorry, select the first three photos.', 'select first three'),
        ('Exposure plus plus', 'exposure,plus plus'), ('exposure, minus and next', 'exposure,minus,next'), ('Select the next 10 images', 'select next ten'), ('Next to me', ''), ('Make it warmer', '')) {
        $meant = [EyeconVoice.Listener]::AllMeant($pair[0]) -join ','
        if ($meant -ne $pair[1]) { throw "'$($pair[0])' was taken for '$meant'" }
    }
    [EyeconVoice.Listener]::Run([string[]]('next|previous*10', 'activate contrast', 'contrast', 'temperature exposure', 'same again', 'up|down|plus|minus|drop*10'), $wav, '', 'none', $false) | Out-Null
    foreach ($pair in ('Plus 5 times.', 'plus plus plus plus plus'), ('+3 times', 'plus plus plus'), ('minus for times', 'minus minus minus minus'), ('Drop contrast', 'contrast,drop'), ('plus 50 times', ''),
        ('Temperature and exposure', 'temperature exposure'), ('Same as previous.', 'same again'), ('Same again, next', 'same again,next'), ('drop', 'drop')) {
        $meant = [EyeconVoice.Listener]::AllMeant($pair[0]) -join ','
        if ($meant -ne $pair[1]) { throw "'$($pair[0])' was taken for '$meant'" }
    }
    [EyeconVoice.Listener]::Run($list, $wav, '', 'none', $false) | Out-Null
    foreach ($pair in ('cull these images', 'cull these pictures'), ('call the photos please', 'cull these pictures'), ('can you cull those pictures', 'cull these pictures'), ('high light', 'highlights'), ('up up', 'up up'), ('select next fine', ''), ('call them back', '')) {
        $meant = [string][EyeconVoice.Listener]::Meant($pair[0])
        if ($meant -ne $pair[1]) { throw "'$($pair[0])' was taken for '$meant'" }
    }
}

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
# Turn the lights, reset the router and copy that do sound like requests. Gemini is told to do nothing with those.
$asked = @($chat | Where-Object { $_.type -eq 'sentence' }).Count
"Ordinary talking taken for a request: $asked (3 are expected)"
if ($asked -gt 3) { throw 'ordinary talking was taken for requests' }
$chat = @($chat | Where-Object { $_.type -ne 'unsure' -and $_.type -ne 'sentence' })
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
