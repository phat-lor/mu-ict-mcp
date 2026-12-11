# MU ICT MCP installer for Windows (PowerShell):
#   irm https://mu-ict-mcp.patna.win/install.ps1 | iex
# Checks for Node.js 22.20+, then opens the local setup page (account, permissions, AI tools).
$ErrorActionPreference = 'Stop'

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Write-Error 'Node.js 22.20 or newer is required. Install it from https://nodejs.org/ (or: winget install OpenJS.NodeJS.LTS), then run this again.'
  return
}

$version = [version](& node -p 'process.versions.node')
if ($version -lt [version]'22.20.0') {
  Write-Error "Node.js $version is too old; 22.20 or newer is required."
  return
}

# npx.cmd, not npx: PowerShell would pick npx.ps1, which the default execution policy refuses to run.
& npx.cmd -y mu-ict-mcp@latest setup
if ($LASTEXITCODE -ne 0) {
  Write-Error "Setup did not finish (npx exit code $LASTEXITCODE)."
}
