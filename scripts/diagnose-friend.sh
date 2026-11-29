#!/usr/bin/env bash
# Read-only diagnostics for the Black Rabbit extension. Run ON the friend Linux PC
# (deploy-to-friend's companion, diagnose-friend.ps1, copies and runs it for you).
# It changes nothing and never prints the bearer token or the API key.

EXT_DIR="${HOME}/.vscode/extensions/remote-typist"
SETTINGS="${HOME}/.config/Code/User/settings.json"
FILES="package.json extension.js human-input.js toolchains.js typing-rhythm.js typing-plan.js"

echo "== 1. Extension files in ${EXT_DIR}"
for f in ${FILES}; do
  if [[ -f "${EXT_DIR}/${f}" ]]; then
    printf "  ok       %-18s %8s bytes  modified %s\n" "${f}" "$(wc -c < "${EXT_DIR}/${f}" | tr -d ' ')" "$(date -r "${EXT_DIR}/${f}" '+%Y-%m-%d %H:%M' 2>/dev/null)"
  else
    echo "  MISSING  ${f}"
  fi
done
if [[ -f "${HOME}/.vscode/extensions/.obsolete" ]] && grep -q "remote-typist" "${HOME}/.vscode/extensions/.obsolete" 2>/dev/null; then
  echo "  NOTE: VS Code has marked remote-typist as obsolete (.obsolete file) and will not load it."
fi

echo
echo "== 2. Do the files parse? (needs node on this PC; skipped otherwise)"
if command -v node >/dev/null 2>&1; then
  echo "  node $(node --version)"
  for f in extension.js human-input.js toolchains.js typing-rhythm.js typing-plan.js; do
    if [[ -f "${EXT_DIR}/${f}" ]]; then
      if out=$(node --check "${EXT_DIR}/${f}" 2>&1); then echo "  ok       ${f}"; else echo "  ERROR    ${f}"; echo "${out}" | head -6 | sed 's/^/           /'; fi
    fi
  done
  if [[ -f "${EXT_DIR}/package.json" ]]; then
    node -e "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')); console.log('  ok       package.json is valid JSON')" "${EXT_DIR}/package.json" 2>&1 | head -3
  fi
else
  echo "  node is not installed here; skipping"
fi

echo
echo "== 3. VS Code"
if command -v code >/dev/null 2>&1; then
  echo "  version: $(code --version 2>/dev/null | head -1)   (the extension needs 1.90 or newer)"
else
  echo "  the 'code' command is not on PATH"
fi
running=$(pgrep -fc "/code |/code$|share/code/code|code-oss|codium" 2>/dev/null || true)
echo "  VS Code processes running: ${running:-0}"

echo
echo "== 4. Listener on port 8787"
if command -v ss >/dev/null 2>&1; then
  ss -ltnp 2>/dev/null | grep -E ":8787\b" | sed 's/^/  /' || echo "  nothing is listening on 8787"
else
  echo "  'ss' not available"
fi

echo
echo "== 5. Settings (token hidden)"
if [[ -f "${SETTINGS}" ]]; then
  grep -E '"remoteTypist\.' "${SETTINGS}" | sed -E 's/("remoteTypist\.token"[[:space:]]*:[[:space:]]*)"[^"]*"/\1"<hidden>"/' | sed 's/^/  /'
  repo=$(grep -E '"remoteTypist\.repoRoot"' "${SETTINGS}" | sed -E 's/.*:[[:space:]]*"([^"]*)".*/\1/' | head -1)
  if [[ -n "${repo}" ]]; then
    if [[ -d "${repo}" ]]; then echo "  repoRoot exists: ${repo}"; else echo "  repoRoot DOES NOT EXIST: ${repo}"; fi
    if [[ -f "${repo}/.vscode/settings.json" ]] && grep -q "remoteTypist" "${repo}/.vscode/settings.json"; then
      echo "  NOTE: ${repo}/.vscode/settings.json also sets remoteTypist values; they override the ones above:"
      grep -E '"remoteTypist\.' "${repo}/.vscode/settings.json" | sed -E 's/("remoteTypist\.token"[[:space:]]*:[[:space:]]*)"[^"]*"/\1"<hidden>"/' | sed 's/^/    /'
    fi
  fi
else
  echo "  ${SETTINGS} not found"
fi

echo
echo "== 6. Desktop session and mouse backend"
if command -v loginctl >/dev/null 2>&1; then
  sid=$(loginctl list-sessions --no-legend 2>/dev/null | awk -v u="${USER}" '$3==u {print $1}' | head -1)
  if [[ -n "${sid}" ]]; then
    echo "  session type: $(loginctl show-session "${sid}" -p Type --value 2>/dev/null)   (must be x11 for the real mouse)"
  else
    echo "  no graphical login session found for ${USER} (VS Code cannot be running without one)"
  fi
fi
if command -v xdotool >/dev/null 2>&1; then echo "  xdotool: installed"; else echo "  xdotool: NOT installed"; fi

echo
echo "== 7. Latest VS Code log: lines about this extension, or load errors"
logdir=$(ls -dt "${HOME}/.config/Code/logs"/*/ 2>/dev/null | head -1)
if [[ -n "${logdir}" ]]; then
  echo "  ${logdir}"
  grep -rhiE "remote-typist|remoteTypist|Cannot find module|SyntaxError|EADDRINUSE|Activating extension .?local\." "${logdir}" 2>/dev/null | tail -25 | cut -c1-400 | sed 's/^/  /'
  echo "  (end of log extract; no lines above means VS Code logged nothing about the extension)"
else
  echo "  no VS Code logs found: VS Code has not been started for this user"
fi
