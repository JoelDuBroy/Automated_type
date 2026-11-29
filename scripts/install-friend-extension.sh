#!/usr/bin/env bash
# Run ON the friend Linux PC after remote-extension files are in place, or:
#   scp -r remote-extension friend:~/remote-typist-ext
#   ssh friend 'bash ~/remote-typist-ext/../scripts/...' 
set -euo pipefail

EXT_SRC="${1:-$HOME/remote-typist-ext}"
EXT_DIR="${HOME}/.vscode/extensions/remote-typist"
REPO_ROOT="${REMOTE_TYPIST_REPO_ROOT:-/home/joel/Applications}"
TOKEN="${REMOTE_TYPIST_TOKEN:-change-this-to-a-strong-secret}"
SETTINGS="${HOME}/.config/Code/User/settings.json"

if [[ ! -f "${EXT_SRC}/extension.js" || ! -f "${EXT_SRC}/package.json" || ! -f "${EXT_SRC}/toolchains.js" || ! -f "${EXT_SRC}/typing-rhythm.js" || ! -f "${EXT_SRC}/typing-plan.js" ]]; then
  echo "Missing extension files in: ${EXT_SRC}"
  echo "Usage: $0 /path/to/remote-extension"
  exit 1
fi

mkdir -p "${EXT_DIR}"
cp -f "${EXT_SRC}/package.json" "${EXT_DIR}/"
cp -f "${EXT_SRC}/extension.js" "${EXT_DIR}/"
cp -f "${EXT_SRC}/human-input.js" "${EXT_DIR}/"
cp -f "${EXT_SRC}/toolchains.js" "${EXT_DIR}/"
cp -f "${EXT_SRC}/typing-rhythm.js" "${EXT_DIR}/"
cp -f "${EXT_SRC}/typing-plan.js" "${EXT_DIR}/"
echo "Installed extension -> ${EXT_DIR}"

if command -v apt-get >/dev/null 2>&1; then
  if ! command -v xdotool >/dev/null 2>&1; then
    echo "Installing xdotool..."
    sudo apt-get update && sudo apt-get install -y xdotool || echo "WARN: xdotool install failed (mouse human-input may be unavailable)"
  fi
fi

mkdir -p "$(dirname "${SETTINGS}")"
if [[ ! -f "${SETTINGS}" ]]; then
  echo '{}' > "${SETTINGS}"
fi

export RT_SETTINGS="${SETTINGS}"
export RT_TOKEN="${TOKEN}"
export RT_REPO="${REPO_ROOT}"
# Optional: choose the LLM provider at deploy time. When left empty, whatever
# is already in settings.json is kept (NVIDIA only on a first install).
export RT_BASE_URL="${REMOTE_TYPIST_BASE_URL:-}"
export RT_MODEL="${REMOTE_TYPIST_MODEL:-}"
python3 <<'PY'
import json, os
path = os.environ["RT_SETTINGS"]
token = os.environ["RT_TOKEN"]
repo = os.environ["RT_REPO"]
base_url = os.environ.get("RT_BASE_URL", "").strip()
model = os.environ.get("RT_MODEL", "").strip()
with open(path, "r", encoding="utf-8") as f:
    try:
        data = json.load(f)
    except Exception:
        data = {}
if not isinstance(data, dict):
    data = {}
data["remoteTypist.host"] = "127.0.0.1"
data["remoteTypist.port"] = 8787
data["remoteTypist.token"] = token
data["remoteTypist.repoRoot"] = repo
# A redeploy must not switch the provider back: only set these when asked to,
# or when nothing is configured yet.
if base_url:
    data["remoteTypist.baseUrl"] = base_url
else:
    data.setdefault("remoteTypist.baseUrl", "https://integrate.api.nvidia.com/v1")
if model:
    data["remoteTypist.model"] = model
else:
    data.setdefault("remoteTypist.model", "nvidia/nemotron-3.5-lightning-30b-a3b")
print("LLM endpoint:", data["remoteTypist.baseUrl"], "| model:", data["remoteTypist.model"])
data["remoteTypist.typingDelayMs"] = 96
data["remoteTypist.chunkChars"] = 1
data["remoteTypist.humanize"] = True
data["remoteTypist.mouse.decisionMinMs"] = 560
data["remoteTypist.mouse.decisionMaxMs"] = 1800
data.setdefault("remoteTypist.humanInput.enabled", True)
with open(path, "w", encoding="utf-8") as f:
    json.dump(data, f, indent=2)
    f.write("\n")
print("Updated settings:", path)
PY

cat <<EOF

Friend PC install complete.
Next:
  1) Restart VS Code
  2) Open folder: ${REPO_ROOT}
  3) Command Palette -> Remote Typist: Set LLM API Key
     (the key must come from the provider shown as "LLM endpoint" above:
      NVIDIA keys start with nvapi-, Anthropic keys with sk-ant-)
  4) Confirm remoteTypist.baseUrl and remoteTypist.model in settings
     belong to that same provider
  5) Status bar should show a robot icon (hover: listening on port 8787)
  6) On your PC: ssh -L 8787:127.0.0.1:8787 USER@FRIEND_HOST
  7) On your PC: node local-sender/ui-server.js -> http://127.0.0.1:8790
EOF
