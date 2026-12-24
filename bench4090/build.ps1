# Run in a VS 2022 x64 Developer PowerShell with CUDA 13.1, CMake and Ninja.
[CmdletBinding()]
param([Parameter(Mandatory)][string]$WorkDir)
$ErrorActionPreference = "Stop"
$commit = "72a7e381cdda2b483f7835f96ecaaf4a25c99727"
$target = Join-Path $env:LOCALAPPDATA "CapetLocal\runtime\glimmer-72a7e38-sm89"
if (Test-Path -LiteralPath $target) { throw "Already installed at $target" }
$src = Join-Path $WorkDir "Glimmer-3090"
$build = Join-Path $WorkDir "build"
if ((Test-Path -LiteralPath $src) -or (Test-Path -LiteralPath $build)) { throw "Choose a clean build directory." }
git clone --no-checkout https://github.com/OrtariaCore/Glimmer-3090.git $src
if ($LASTEXITCODE) { throw "Clone failed" }
git -C $src checkout --detach $commit
if ($LASTEXITCODE) { throw "Checkout failed" }
git -C $src apply (Join-Path $PSScriptRoot "msvc.patch")
if ($LASTEXITCODE) { throw "MSVC patch failed" }
cmake -S $src -B $build -G Ninja -DCMAKE_BUILD_TYPE=Release -DGGML_CUDA=ON -DCMAKE_CUDA_ARCHITECTURES=89-real -DLLAMA_BUILD_UI=OFF -DLLAMA_BUILD_TESTS=OFF -DLLAMA_OPENSSL=OFF -DGGML_NATIVE=ON
if ($LASTEXITCODE) { throw "Configuration failed" }
cmake --build $build -j 8 --target llama-server
if ($LASTEXITCODE) { throw "Build failed" }
Copy-Item -LiteralPath (Join-Path $build "bin") -Destination $target -Recurse
