# Run on a real PC: how quick and how right each speech engine setting is there. Takes about a minute. Makes no
# sound, doesn't use the microphone, and closes everything it starts.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech, System.Net.Http, System.Windows.Forms
$home_ = Join-Path $env:LOCALAPPDATA 'EyeconVoice'
$phrases = 'exposure', 'select next ten', 'quick edit', 'straighten'
$hints = 'Commands: up up, down down, plus plus, minus minus, next next, same again, batch edit, copy to selected, undo that, temperature, tint, exposure, contrast, highlights, shadows, whites, blacks, select all, select next ten, quick edit, auto, straighten.'
$format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo 16000, Sixteen, Mono
$sounds = foreach ($p in $phrases) {
    $voice = New-Object System.Speech.Synthesis.SpeechSynthesizer
    $file = [IO.Path]::GetTempFileName()
    $voice.SetOutputToWaveFile($file, $format); $voice.Speak($p); $voice.Dispose()
    , [IO.File]::ReadAllBytes($file); Remove-Item $file
}
"Power: $([Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus)"
$http = New-Object Net.Http.HttpClient
$http.Timeout = [TimeSpan]::FromSeconds(15)
$port = 18300
foreach ($try in @(
        @('whisper-gpu', ''), @('whisper-gpu', '-fa'), @('whisper-gpu', '-fa -ac 768'), @('whisper-gpu', '-fa -ac 512'),
        @('whisper', '-ac 512 -t 4'), @('whisper', '-ac 512 -t 8'))) {
    $folder = Join-Path $home_ $try[0]
    if (-not (Test-Path "$folder\whisper-server.exe")) { continue }
    $port++
    $server = Start-Process "$folder\whisper-server.exe" "-m `"$folder\model.bin`" --host 127.0.0.1 --port $port -nt -sns -nf $($try[1])" -PassThru -WindowStyle Hidden
    try {
        $answers = @()
        foreach ($i in 0..$sounds.Count) {   # the first is only to warm up
            $form = New-Object Net.Http.MultipartFormDataContent
            $form.Add((New-Object Net.Http.ByteArrayContent (, $sounds[[Math]::Max(0, $i - 1)])), 'file', 'a.wav')
            $form.Add((New-Object Net.Http.StringContent 'text'), 'response_format')
            $form.Add((New-Object Net.Http.StringContent $hints), 'prompt')
            if ($i -eq 0) {
                foreach ($wait in 1..40) { try { $c = New-Object Net.Sockets.TcpClient '127.0.0.1', $port; $c.Close(); break } catch { Start-Sleep -Milliseconds 300 } }
            }
            $clock = [Diagnostics.Stopwatch]::StartNew()
            $text = $http.PostAsync("http://127.0.0.1:$port/inference", $form).Result.Content.ReadAsStringAsync().Result.Trim()
            if ($i -gt 0) { $answers += "$text ($($clock.ElapsedMilliseconds) ms)" }
        }
        "$($try -join ' '): $($answers -join ' | ')"
    } catch { "$($try -join ' '): $($_.Exception.Message)" }
    finally { if (-not $server.HasExited) { $server.Kill() } }
}
