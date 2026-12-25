# Installs the better speech engine, whisper.cpp, for the current Windows user: about 70 MB from its official
# GitHub and Hugging Face pages. Everything it hears stays on this PC. Without it, voice control still works using
# Windows' own speech recognition.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$dest = Join-Path $env:LOCALAPPDATA 'EyeconVoice\whisper'
if ((Test-Path "$dest\whisper-server.exe") -and (Test-Path "$dest\model.bin")) { Write-Host 'Speech engine is already installed.'; return }

function Get-Checked($url, $file, $sha256) {
    Invoke-WebRequest $url -OutFile $file -UseBasicParsing
    if ((Get-FileHash $file -Algorithm SHA256).Hash -ne $sha256) { throw "The download from $url was not the file expected." }
}

$tmp = Join-Path ([IO.Path]::GetTempPath()) "eyecon-speech-$([guid]::NewGuid())"
New-Item -ItemType Directory $tmp | Out-Null
try {
    Write-Host 'Downloading the speech engine (about 70 MB)...'
    Get-Checked 'https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-x64.zip' "$tmp\engine.zip" 'ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b'
    Get-Checked 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en-q5_1.bin' "$tmp\model.bin" '4BAF70DD0D7C4247BA2B81FAFD9C01005AC77C2F9EF064E00DCF195D0E2FDD2F'
    Expand-Archive "$tmp\engine.zip" "$tmp\engine"
    New-Item -ItemType Directory -Force $dest | Out-Null
    Copy-Item "$tmp\engine\Release\whisper-server.exe", "$tmp\engine\Release\whisper.dll", "$tmp\engine\Release\ggml*.dll", "$tmp\model.bin" $dest
    Write-Host 'Speech engine installed.'
} finally {
    Remove-Item $tmp -Recurse -Force
}
