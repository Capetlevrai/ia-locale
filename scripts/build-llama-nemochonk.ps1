<#
.SYNOPSIS
  Compile et installe le moteur llama.cpp PR #35028 (support Mistral 5 / NemoChonk-Nano-95B-A7B)
  dans le dossier runtime de CapetLocal (respecte CAPET_LOCAL_HOME et home.txt).
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\scripts\build-llama-nemochonk.ps1
  powershell -ExecutionPolicy Bypass -File .\scripts\build-llama-nemochonk.ps1 -CudaArch 89 -BuildRoot D:\nemochonk-build
#>
param(
  [string]$BuildRoot = (Join-Path $env:TEMP "llama-nemochonk-build"),
  [string]$DataDir = "",
  [string]$CudaArch = "89",
  [string]$Commit = "6393bdbefad7485a409727283205d2e0cf8f69fa"
)

$ErrorActionPreference = "Stop"

function Resolve-CapetDataDir([string]$explicit) {
  if ($explicit) { return $explicit }
  if ($env:CAPET_LOCAL_HOME) { return $env:CAPET_LOCAL_HOME }
  $defaultBase = Join-Path $env:LOCALAPPDATA "CapetLocal"
  $pointer = Join-Path $defaultBase "home.txt"
  if (Test-Path $pointer) {
    $target = (Get-Content -Raw -Encoding UTF8 $pointer).TrimStart([char]0xFEFF).Trim()
    if ($target) { return $target }
  }
  return $defaultBase
}

function Invoke-Git([string[]]$gitArgs) {
  & git @gitArgs
  if ($LASTEXITCODE -ne 0) {
    throw "git $($gitArgs -join ' ') a échoué (code $LASTEXITCODE)"
  }
}

$DataDir = Resolve-CapetDataDir $DataDir

# 1. Locate Visual Studio 2022 vcvars64.bat (required by CUDA nvcc host compiler check).
$vcvars = Get-ChildItem "C:\Program Files\Microsoft Visual Studio\2022", "C:\Program Files (x86)\Microsoft Visual Studio\2022" -Recurse -Filter "vcvars64.bat" -ErrorAction SilentlyContinue |
  Select-Object -First 1 -ExpandProperty FullName
if (-not $vcvars) {
  throw "Visual Studio 2022 (vcvars64.bat) introuvable. Installe Visual Studio 2022 Build Tools avec C++."
}

# 2. Detect CUDA Toolkit version.
$cudaRoot = Get-ChildItem "C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA" -Directory -ErrorAction SilentlyContinue |
  Sort-Object { [version]($_.Name -replace '^v', '') } -Descending | Select-Object -First 1
if (-not $cudaRoot) {
  throw "CUDA Toolkit introuvable dans C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA."
}
$cudaVer = $cudaRoot.Name -replace '^v', ''
Write-Host "DataDir : $DataDir"
Write-Host "VS 2022 : $vcvars"
Write-Host "CUDA    : $cudaVer ($($cudaRoot.FullName))"

# 3. Fetch pinned commit from ggml-org/llama.cpp PR #35028.
$repoDir = Join-Path $BuildRoot "llama.cpp"
New-Item -ItemType Directory -Force $BuildRoot | Out-Null
if (-not (Test-Path (Join-Path $repoDir ".git"))) {
  Invoke-Git @("init", $repoDir)
  Invoke-Git @("-C", $repoDir, "remote", "add", "origin", "https://github.com/ggml-org/llama.cpp.git")
}
& git -C $repoDir fetch --depth 1 origin $Commit
if ($LASTEXITCODE -ne 0) {
  Invoke-Git @("-C", $repoDir, "fetch", "--depth", "50", "origin", "refs/pull/35028/head")
}
Invoke-Git @("-C", $repoDir, "checkout", "-f", $Commit)
$head = (& git -C $repoDir rev-parse HEAD).Trim()
if ($LASTEXITCODE -ne 0 -or $head -ne $Commit) {
  throw "Commit inattendu après checkout : attendu $Commit, obtenu $head"
}
Write-Host "llama.cpp PR #35028 commit vérifié : $head"

# 4. Configure and build llama-server + llama-cli with CUDA + Ninja.
$buildDir = Join-Path $repoDir "build"
if (Test-Path $buildDir) { Remove-Item -Recurse -Force $buildDir }
$bat = @"
@echo off
call "$vcvars"
if errorlevel 1 exit /b %errorlevel%
cd /d "$repoDir"
cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES=$CudaArch -DLLAMA_BUILD_UI=OFF -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_CURL=OFF
if errorlevel 1 exit /b %errorlevel%
cmake --build build --target llama-server llama-cli -j $env:NUMBER_OF_PROCESSORS
if errorlevel 1 exit /b %errorlevel%
"@
$batPath = Join-Path $BuildRoot "build.bat"
Set-Content -Path $batPath -Value $bat -Encoding ASCII
cmd.exe /c "`"$batPath`""
if ($LASTEXITCODE -ne 0) { throw "Compilation llama.cpp échouée (code $LASTEXITCODE)" }

# 5. Install binaries + CUDA runtime DLLs into <DataDir>\runtime\pr35028-cuda-<ver>.
$dest = Join-Path $DataDir "runtime\pr35028-cuda-$cudaVer"
New-Item -ItemType Directory -Force $dest | Out-Null
Copy-Item (Join-Path $buildDir "bin\*") -Destination $dest -Force
foreach ($binDir in @((Join-Path $cudaRoot.FullName "bin\x64"), (Join-Path $cudaRoot.FullName "bin"))) {
  if (Test-Path $binDir) {
    Get-ChildItem $binDir -Filter "cu*64_*.dll" -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match '^(cudart|cublas|cublasLt)64_' } |
      Copy-Item -Destination $dest -Force
  }
}

$exe = Join-Path $dest "llama-server.exe"
& $exe --version
if ($LASTEXITCODE -ne 0) { throw "Échec de vérification de $exe --version (code $LASTEXITCODE)" }
Write-Host "`nMoteur installé et vérifié dans : $dest" -ForegroundColor Green
