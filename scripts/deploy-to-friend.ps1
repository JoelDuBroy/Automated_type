# Deploy remote-extension to a friend Linux PC over SSH/SCP.
# Usage:
#   .\scripts\deploy-to-friend.ps1 -FriendHost joel@friend-hostname
#   .\scripts\deploy-to-friend.ps1 -FriendHost joel@192.168.1.20 -Token "my-secret" -RepoRoot "/home/joel/Applications"
#   .\scripts\deploy-to-friend.ps1 -FriendHost joel@192.168.1.20 -BaseUrl "https://api.anthropic.com/v1" -Model "claude-opus-5-5"

param(
  [Parameter(Mandatory = $true)]
  [string]$FriendHost,

  [string]$Token = "change-this-to-a-strong-secret",

  [string]$RepoRoot = "/home/joel/Applications",

  # Optional LLM provider. Leave empty to keep what the friend PC already has.
  # Anthropic example: -BaseUrl "https://api.anthropic.com/v1" -Model "claude-opus-5-5"
  [string]$BaseUrl = "",

  [string]$Model = ""
)

# These values are placed inside a single-quoted remote shell string.
foreach ($value in @($Token, $RepoRoot, $BaseUrl, $Model)) {
  if ($value -match "'") { throw "Parameters must not contain a single quote: $value" }
}

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$ext = Join-Path $root "remote-extension"
$installScript = Join-Path $PSScriptRoot "install-friend-extension.sh"

foreach ($file in @("package.json", "extension.js", "human-input.js", "toolchains.js", "typing-rhythm.js", "typing-plan.js")) {
  if (-not (Test-Path (Join-Path $ext $file))) {
    throw "remote-extension/$file not found"
  }
}

Write-Host "Copying extension to ${FriendHost}:~/remote-typist-ext ..."
ssh $FriendHost "mkdir -p ~/remote-typist-ext ~/remote-typist-scripts"
scp (Join-Path $ext "package.json") "${FriendHost}:~/remote-typist-ext/"
scp (Join-Path $ext "extension.js") "${FriendHost}:~/remote-typist-ext/"
scp (Join-Path $ext "human-input.js") "${FriendHost}:~/remote-typist-ext/"
scp (Join-Path $ext "toolchains.js") "${FriendHost}:~/remote-typist-ext/"
scp (Join-Path $ext "typing-rhythm.js") "${FriendHost}:~/remote-typist-ext/"
scp (Join-Path $ext "typing-plan.js") "${FriendHost}:~/remote-typist-ext/"
scp $installScript "${FriendHost}:~/remote-typist-scripts/install-friend-extension.sh"

Write-Host "Running install on friend PC..."
ssh $FriendHost "chmod +x ~/remote-typist-scripts/install-friend-extension.sh; REMOTE_TYPIST_TOKEN='$Token' REMOTE_TYPIST_REPO_ROOT='$RepoRoot' REMOTE_TYPIST_BASE_URL='$BaseUrl' REMOTE_TYPIST_MODEL='$Model' bash ~/remote-typist-scripts/install-friend-extension.sh ~/remote-typist-ext"

Write-Host ""
Write-Host "Deploy finished."
Write-Host "On YOUR PC open the tunnel:"
Write-Host "  ssh -L 8787:127.0.0.1:8787 $FriendHost"
Write-Host "Then:"
Write-Host "  node .\local-sender\ui-server.js"
Write-Host "  open http://127.0.0.1:8790"
Write-Host "Use the same Bearer token: $Token"
