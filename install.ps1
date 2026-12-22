#Requires -Version 5.1
<#
.SYNOPSIS
  INCEPTION installer for Windows (x64).
  Installs the native Rust inception.exe and adds its directory to PATH so `inception`
  works from any shell (PowerShell, cmd.exe, Git Bash, Windows Terminal).

.DESCRIPTION
  When run from an elevated (Administrator) PowerShell, installs machine-wide to
  %ProgramFiles%\Inception and adds it to the Machine PATH.
  Otherwise installs per-user to %LOCALAPPDATA%\Programs\Inception and adds it to the User PATH.
  Use -User or -Machine to force a scope. No admin prompt is shown automatically.
  The native Rust build is currently published for Windows x64 only.

.EXAMPLE
  irm https://github.com/Nitrous-0xide/inception/releases/latest/download/install.ps1 | iex

.EXAMPLE
  .\install.ps1 -Version v0.1.0 -Machine
#>
[CmdletBinding()]
param(
    [string]$Version = "latest",
    [string]$InstallDir = "",
    [switch]$User,
    [switch]$Machine,
    [switch]$NoVerify
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$Repo = "Nitrous-0xide/inception"

function Get-File {
    param([string]$Url, [string]$OutFile)
    try {
        Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing
    } catch {
        # PowerShell 7 removed/ignored -UseBasicParsing; retry without it.
        Invoke-WebRequest -Uri $Url -OutFile $OutFile
    }
}

# TLS 1.2 for Windows PowerShell 5.1
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch { }

$baseUrl = "https://github.com/$Repo/releases/latest/download"
if ($Version -and $Version -ne "latest") {
    $tag = if ($Version.StartsWith("v")) { $Version } else { "v$Version" }
    $baseUrl = "https://github.com/$Repo/releases/download/$tag"
}
if ($env:INCEPTION_RELEASE_URL) { $baseUrl = $env:INCEPTION_RELEASE_URL }

$cpu = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
if ($cpu -ne "AMD64") {
    throw "The native Rust build of INCEPTION is currently published for Windows x64 only (detected: $cpu)."
}
$assetName = "inception-rs-windows-x64.exe"
$sumsName = "native-SHA256SUMS"

$isAdmin = $false
try {
    $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    $isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
} catch { }

if (-not $InstallDir) {
    if ($Machine -or ($isAdmin -and -not $User)) {
        $InstallDir = Join-Path $env:ProgramFiles "Inception"
        $scope = "Machine"
    } else {
        $InstallDir = Join-Path $env:LOCALAPPDATA "Programs\Inception"
        $scope = "User"
    }
} else {
    $scope = if ($Machine) { "Machine" } else { "User" }
}

if ($scope -eq "Machine" -and -not $isAdmin) {
    throw "Installing machine-wide requires an elevated (Administrator) PowerShell. Run this installer as Administrator, or omit -Machine for a per-user install."
}

$tmp = Join-Path ([IO.Path]::GetTempPath()) ("inception-install-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null
try {
    $downloaded = Join-Path $tmp "inception.exe"
    $url = "$baseUrl/$assetName"
    Write-Host "Downloading INCEPTION ($assetName) from $baseUrl ..."
    Get-File -Url $url -OutFile $downloaded

    if (-not $NoVerify) {
        try {
            $sumsFile = Join-Path $tmp $sumsName
            Get-File -Url "$baseUrl/$sumsName" -OutFile $sumsFile
            $expected = $null
            foreach ($line in Get-Content -Path $sumsFile) {
                $parts = ($line.Trim() -split "\s+")
                if ($parts.Length -ge 2) {
                    $name = $parts[1].TrimStart("*")
                    if ($name -ieq $assetName) { $expected = $parts[0].ToLower(); break }
                }
            }
            if ($expected) {
                $actual = (Get-FileHash -Path $downloaded -Algorithm SHA256).Hash.ToLower()
                if ($actual -ne $expected) {
                    throw "SHA-256 mismatch for $assetName (expected $expected, got $actual). Aborting."
                }
                Write-Host "Checksum verified."
            } else {
                Write-Warning "No checksum entry for $assetName in $sumsName; continuing."
            }
        } catch {
            if ($_.Exception.Message -like "*SHA-256 mismatch*") { throw }
            Write-Warning "Could not verify checksum ($($_.Exception.Message)); continuing."
        }
    }

    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    $dest = Join-Path $InstallDir "inception.exe"
    Copy-Item -Path $downloaded -Destination $dest -Force

    # Add InstallDir to PATH for the chosen scope (persisted for new shells).
    $current = [Environment]::GetEnvironmentVariable("Path", $scope)
    $entries = @()
    if ($current) { $entries = @($current.Split(";") | Where-Object { $_ -and $_.Trim() }) }
    $normalized = $InstallDir.TrimEnd("\")
    $present = $false
    foreach ($e in $entries) {
        if ($e.TrimEnd("\") -ieq $normalized) { $present = $true; break }
    }
    if (-not $present) {
        $newPath = (@($entries) + @($InstallDir)) -join ";"
        [Environment]::SetEnvironmentVariable("Path", $newPath, $scope)
    }
    # Make it immediately available in this PowerShell session too.
    if (-not (($env:Path -split ";") | Where-Object { $_.TrimEnd("\") -ieq $normalized })) {
        $env:Path = "$InstallDir;$env:Path"
    }

    $version = (& $dest --version) 2>&1 | Out-String
    Write-Host "Installed: $($version.Trim())"
    Write-Host "Location:  $dest"
    Write-Host "PATH:      added $InstallDir to $scope PATH"
    Write-Host "Open a new shell (PowerShell, cmd, or Git Bash) and run: inception"
} finally {
    Remove-Item -Path $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
