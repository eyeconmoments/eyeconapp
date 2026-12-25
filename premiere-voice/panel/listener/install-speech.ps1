# Installs the better speech engine, whisper.cpp, for the current Windows user from its official GitHub and Hugging
# Face pages. Everything it hears stays on this PC. Every PC gets the small one (about 70 MB). A PC with a good
# NVIDIA graphics card also gets a much more accurate one that runs on the card (about 1 GB). Without either, voice
# control still works using Windows' own speech recognition.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$releases = 'https://github.com/ggml-org/whisper.cpp/releases/download'
$models = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main'

function Get-Checked($url, $file, $sha256) {
    Invoke-WebRequest $url -OutFile $file -UseBasicParsing
    if ((Get-FileHash $file -Algorithm SHA256).Hash -ne $sha256) { throw "The download from $url was not the file expected." }
}

function Install-Engine($folder, $label, $engineUrl, $engineSha, $modelUrl, $modelSha) {
    $dest = Join-Path $env:LOCALAPPDATA "EyeconVoice\$folder"
    $haveModel = (Test-Path "$dest\model.bin") -and (Get-FileHash "$dest\model.bin" -Algorithm SHA256).Hash -eq $modelSha
    $haveEngine = Test-Path "$dest\whisper-server.exe"
    if ($haveModel -and $haveEngine) { Write-Host "The $label is already installed."; return }
    $tmp = Join-Path ([IO.Path]::GetTempPath()) "eyecon-speech-$([guid]::NewGuid())"
    New-Item -ItemType Directory $tmp | Out-Null
    try {
        Write-Host "Downloading the $label..."
        New-Item -ItemType Directory -Force $dest | Out-Null
        if (-not $haveEngine) {
            Get-Checked $engineUrl "$tmp\engine.zip" $engineSha
            Expand-Archive "$tmp\engine.zip" "$tmp\engine"
            $wanted = 'whisper.dll', 'ggml*.dll', 'cublas64*.dll', 'cublasLt64*.dll', 'cudart64*.dll', 'whisper-server.exe'
            foreach ($name in $wanted) { Copy-Item "$tmp\engine\Release\$name" $dest }
        }
        if (-not $haveModel) {
            Get-Checked $modelUrl "$tmp\model.bin" $modelSha
            Move-Item "$tmp\model.bin" "$dest\model.bin" -Force
        }
        Write-Host "The $label is installed."
    } finally {
        Remove-Item $tmp -Recurse -Force
    }
}

# The graphics card version needs driver 551 or newer and about 1 GB of the card's memory.
function Test-GraphicsCard {
    $tool = Join-Path $env:SystemRoot 'System32\nvidia-smi.exe'
    if (-not (Test-Path $tool)) { return $false }
    $first = @(& $tool --query-gpu=driver_version,memory.total --format=csv,noheader,nounits)[0] -split ','
    return $first.Count -eq 2 -and [int]($first[0].Split('.')[0]) -ge 551 -and [int]$first[1] -ge 3500
}

Install-Engine 'whisper' 'speech engine (about 70 MB)' `
    "$releases/b5907/whisper-bin-x64.zip" 'ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b' `
    "$models/ggml-base.en-q5_1.bin" '4baf70dd0d7c4247ba2b81fafd9c01005ac77c2f9ef064e00dcf195d0e2fdd2f'
if (Test-GraphicsCard) {
    Install-Engine 'whisper-gpu' 'graphics card speech engine (about 1 GB)' `
        "$releases/v1.7.6/whisper-cublas-12.4.0-bin-x64.zip" '3fc4d3ebd9a678313de50c04d9e59c43117ae190f0cb7bff602d4aeefc4efe3d' `
        "$models/ggml-large-v3-turbo-q5_0.bin" '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2'
}
