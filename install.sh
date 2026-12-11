#!/bin/sh
# MU ICT MCP installer for macOS and Linux:
#   curl -fsSL https://mu-ict-mcp.patna.win/install.sh | sh
# Checks for Node.js 22.20+ and npx, then opens the local setup page (account, permissions, AI tools).
set -eu

REQUIRED_MAJOR=22
REQUIRED_MINOR=20

fail() {
  printf 'mu-ict-mcp: %s\n' "$1" >&2
  exit 1
}

# Everything runs from the last line, so a download cut short runs nothing.
main() {
  if ! command -v node >/dev/null 2>&1; then
    fail "Node.js ${REQUIRED_MAJOR}.${REQUIRED_MINOR} or newer is required. Install it from https://nodejs.org/ (or with your package manager), then run this again."
  fi

  version=$(node -p 'process.versions.node')
  major=${version%%.*}
  rest=${version#*.}
  minor=${rest%%.*}
  if [ "$major" -lt "$REQUIRED_MAJOR" ] || { [ "$major" -eq "$REQUIRED_MAJOR" ] && [ "$minor" -lt "$REQUIRED_MINOR" ]; }; then
    fail "Node.js ${version} is too old; ${REQUIRED_MAJOR}.${REQUIRED_MINOR} or newer is required."
  fi

  if ! command -v npx >/dev/null 2>&1; then
    fail "npx (part of npm) is required. Install npm with your package manager (for example: sudo apt install npm, sudo pacman -S npm, sudo dnf install npm), then run this again."
  fi

  # Read from the terminal, not the pipe, so setup can be stopped with Ctrl-C. Opening /dev/tty is the
  # test: it exists and is readable even with no controlling terminal (CI, an AI agent, ssh without -t).
  if (: </dev/tty) 2>/dev/null; then
    exec npx -y mu-ict-mcp@latest setup </dev/tty
  fi
  exec npx -y mu-ict-mcp@latest setup
}

main
