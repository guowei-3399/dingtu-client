param(
  [string]$Version = "0.1.0",
  [string]$SingBoxAmd64 = "",
  [string]$SingBoxArm64 = ""
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
Push-Location $Root
try {
  Write-Host ">>> 1. Running go vet & go test..."
  go vet ./...
  if ($LASTEXITCODE -ne 0) { throw "go vet failed" }
  go test -v ./...
  if ($LASTEXITCODE -ne 0) { throw "go test failed" }

  Write-Host ">>> 2. Verifying embedded live production-trust.json SHA-256..."
  $TrustSha = (Get-FileHash -Path (Join-Path $Root "internal\trust\production-trust.json") -Algorithm SHA256).Hash.ToLower()
  $ExpectedTrustSha = "680f39a5442e2a560edea8dbb2ffdb19628cc3594c732c570aae1179f23d0620"
  if ($TrustSha -ne $ExpectedTrustSha) {
    throw "Trust SHA-256 mismatch: got $TrustSha expected $ExpectedTrustSha"
  }

  $ShortSha = (git -C $Root rev-parse --short=8 HEAD 2>$null)
  if (-not $ShortSha) { $ShortSha = "00000000" }

  $DistDir = Join-Path $Root "dist"
  New-Item -ItemType Directory -Force -Path $DistDir | Out-Null

  $LdFlags = "-s -w -X main.version=$Version -X main.commit=$ShortSha"
  $Sums = @()
  $ArchHashes = @{}

  foreach ($Arch in @("amd64", "arm64")) {
    Write-Host ">>> 3. Building static linux/$Arch binary..."
    $StageDir = Join-Path $DistDir "stage-$Arch"
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $StageDir
    New-Item -ItemType Directory -Force -Path $StageDir | Out-Null

    $BinOut = Join-Path $StageDir "dingtu"
    $env:CGO_ENABLED = "0"
    $env:GOOS = "linux"
    $env:GOARCH = $Arch
    go build -trimpath -ldflags $LdFlags -o $BinOut ./cmd/dingtu
    if ($LASTEXITCODE -ne 0) { throw "go build failed for linux/$Arch" }

    Copy-Item -Path (Join-Path $Root "deploy\dingtu.service") -Destination (Join-Path $StageDir "dingtu.service") -Force

    $SingBoxSrc = if ($Arch -eq "amd64") { $SingBoxAmd64 } else { $SingBoxArm64 }
    if ($SingBoxSrc -and (Test-Path $SingBoxSrc)) {
      Copy-Item -Path $SingBoxSrc -Destination (Join-Path $StageDir "sing-box") -Force
    }

    $ArchiveName = "dingtu-cli-$Version-$ShortSha-linux-$Arch.tar.gz"
    $ArchivePath = Join-Path $DistDir $ArchiveName
    tar -czf $ArchivePath -C $StageDir .
    if ($LASTEXITCODE -ne 0) { throw "tar failed for $ArchiveName" }

    $ArchHash = (Get-FileHash -Path $ArchivePath -Algorithm SHA256).Hash.ToLower()
    $BinHash = (Get-FileHash -Path $BinOut -Algorithm SHA256).Hash.ToLower()
    $ArchHashes[$Arch] = $ArchHash
    $Sums += "$ArchHash  $ArchiveName"
    Write-Host "    Built $ArchiveName ($((Get-Item $ArchivePath).Length) bytes) SHA-256: $ArchHash"
    Write-Host "    ELF linux/$Arch dingtu ($((Get-Item $BinOut).Length) bytes) SHA-256: $BinHash"
  }

  Write-Host ">>> 4. Rendering zero-arg install-dingtu-cli.sh (UTF-8 no BOM, LF)..."
  $InstTpl = Get-Content -Path (Join-Path $Root "deploy\install-dingtu-cli.sh") -Raw -Encoding UTF8
  $InstRendered = $InstTpl.Replace("@@VERSION@@", $Version).Replace("@@SHORTSHA@@", $ShortSha).Replace("@@SHA256_AMD64@@", $ArchHashes["amd64"]).Replace("@@SHA256_ARM64@@", $ArchHashes["arm64"])
  $InstRendered = $InstRendered.Replace("`r`n", "`n").Replace("`r", "`n")
  if ($InstRendered -match "@@[A-Z0-9_]+@@") {
    throw "Unreplaced placeholder detected in rendered install-dingtu-cli.sh"
  }
  $InstOutPath = Join-Path $DistDir "install-dingtu-cli.sh"
  $Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($InstOutPath, $InstRendered, $Utf8NoBom)

  $InstItem = Get-Item $InstOutPath
  $InstSha = (Get-FileHash -Path $InstOutPath -Algorithm SHA256).Hash.ToLower()
  $Sums += "$InstSha  install-dingtu-cli.sh"
  Write-Host "    Rendered $InstOutPath ($($InstItem.Length) bytes) SHA-256: $InstSha"

  $SumsPath = Join-Path $DistDir "SHA256SUMS.txt"
  [System.IO.File]::WriteAllText($SumsPath, ($Sums -join "`n") + "`n", $Utf8NoBom)
  Write-Host ">>> Release artifacts written to $DistDir"
} finally {
  Remove-Item Env:CGO_ENABLED -ErrorAction SilentlyContinue
  Remove-Item Env:GOOS -ErrorAction SilentlyContinue
  Remove-Item Env:GOARCH -ErrorAction SilentlyContinue
  Pop-Location
}
