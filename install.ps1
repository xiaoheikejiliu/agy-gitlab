# agy-gitlab one-command installer for Windows (PowerShell)
# Local usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 doctor
# Remote usage:
#   irm https://raw.githubusercontent.com/xiaoheikejiliu/agy-gitlab/main/install.ps1 | iex

param(
  [Parameter(Position = 0)]
  [string]$Command = "install",
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$ExtraArgs
)

$ErrorActionPreference = "Stop"
$RepoUrl = if ($env:AGY_GITLAB_REPO) { $env:AGY_GITLAB_REPO } else { "https://github.com/xiaoheikejiliu/agy-gitlab.git" }
$DefaultTarget = Join-Path $env:USERPROFILE ".gemini\config\plugins\gitlab-hub"

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Error "Node.js >= 20 is required. Install Node.js first: https://nodejs.org/"
  exit 1
}

$NodeMajor = [int](node -p "process.versions.node.split('.')[0]")
if ($NodeMajor -lt 20) {
  Write-Error "Node.js >= 20 is required (found $(node -v))."
  exit 1
}

$ScriptDir = if ($PSCommandPath) { Split-Path -Parent $PSCommandPath } else { "" }
$LocalPluginJson = if ($ScriptDir) { Join-Path $ScriptDir "plugin.json" } else { "" }
$LocalInstaller = if ($ScriptDir) { Join-Path $ScriptDir "scripts\install.mjs" } else { "" }

if ($ScriptDir -and (Test-Path $LocalPluginJson) -and (Test-Path $LocalInstaller)) {
  $ServerDist = Join-Path $ScriptDir "dist\mcp-server.mjs"
  $HtmlDist = Join-Path $ScriptDir "dist\app.html"
  if (-not (Test-Path $ServerDist) -or -not (Test-Path $HtmlDist)) {
    Write-Host "Building gitlab-hub runtime bundle..."
    Push-Location $ScriptDir
    try {
      npm install --no-audit --no-fund
      npm run build
    } finally {
      Pop-Location
    }
  }
  & node $LocalInstaller $Command @ExtraArgs
  exit $LASTEXITCODE
}

if ($Command -ne "install" -and (Test-Path (Join-Path $DefaultTarget "scripts\install.mjs"))) {
  & node (Join-Path $DefaultTarget "scripts\install.mjs") $Command @ExtraArgs
  exit $LASTEXITCODE
}

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
  Write-Error "git is required for remote installation."
  exit 1
}

$TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-gitlab-install-" + [System.Guid]::NewGuid().ToString("N"))
try {
  Write-Host "Cloning agy-gitlab from $RepoUrl..."
  git clone --depth 1 $RepoUrl $TmpDir
  & node (Join-Path $TmpDir "scripts\install.mjs") $Command @ExtraArgs
  exit $LASTEXITCODE
} finally {
  if (Test-Path $TmpDir) {
    Remove-Item -Recurse -Force $TmpDir -ErrorAction SilentlyContinue
  }
}
