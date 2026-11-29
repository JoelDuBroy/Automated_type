# Read-only check of the extension on the friend Linux PC. Changes nothing there
# and prints no secrets. You will be asked for the SSH password (twice: copy, run).
# Usage:
#   .\scripts\diagnose-friend.ps1 -FriendHost joel@192.168.1.20

param(
  [Parameter(Mandatory = $true)]
  [string]$FriendHost
)

$ErrorActionPreference = "Stop"
$script = Join-Path $PSScriptRoot "diagnose-friend.sh"
if (-not (Test-Path $script)) { throw "scripts/diagnose-friend.sh not found" }

ssh $FriendHost "mkdir -p ~/remote-typist-scripts"
scp $script "${FriendHost}:~/remote-typist-scripts/diagnose-friend.sh"
ssh $FriendHost "bash ~/remote-typist-scripts/diagnose-friend.sh"
