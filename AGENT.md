# Remote Typist — Agent Rules

Follow these rules for every change and every reply in this repository.

---

## 1. Product intent

Remote Typist is a **two-machine** coding agent:

- **Your PC** sends only the problem / prompt and watches progress.
- **Friend PC** runs the VS Code extension: LLM planning, real typing, OS mouse, setup/build/test, SSE events.

Do **not** redesign this into a single-machine app unless the user explicitly asks.

Primary user experience they want:

- They do **not** need to watch the friend’s screen.
- They want **live first-person senior-engineer speech** that matches what is happening on the friend PC **right now**.
- Fastest path for that speech: **Live narration UI** at `http://127.0.0.1:8790` (not chat relay).

---

## 2. Language

- **No Korean** (or other non-English) in code, config, comments, commits, README, UI copy, or narration strings.
- Product docs and agent-facing text in this repo stay **English**.
- User chat may be Korean; answers to the user may be Korean when they write Korean.
- When showing what Live narration says, show **full first-person prose**, never telegraphic chips like `Running build…` / `Build failed…`.

---

## 3. Narration (EN + FR)

- All structured friend-PC events map to **complete first-person senior explanations** in **English and French** (`local-sender/narration.js` → `narratePair`).
- Tone: senior software engineer at the keyboard — deliberate, small edits, verify, fix.
- Free-form LLM `thinking` / `narrate` text: show EN as-is; FR may frame with `Je note ceci : …` when untranslated.
- Keep narration **synchronized with friend-PC events** (SSE). Do not invent progress that did not happen.
- Prefer the UI live feed for real-time; chat/agent relay is slower and turn-based.

---

## 4. Control UX

- **One Prompt box** — no separate “Problem draft” vs “live prompt” duality.
- **Start** — begin a job with the current prompt as `problem`.
- **Send now** — while a job runs, `POST /api/job/{id}/steer` so the friend PC **interrupts immediately** and re-plans (requirements can change mid-session).
- **Pause / Resume** — stop and continue from the same point (`/pause`, `/resume`). UI buttons; CLI Ctrl+C toggles pause/resume.
- **Cancel** — hard stop at next safe point (`/cancel`; CLI Ctrl+Break / SIGTERM). A running build/test command is stopped.
- **Speed** — typing speed slider + characters-per-keystroke box; `POST /api/job/{id}/options` changes `typingDelayMs` / `chunkChars` on a running job from the next keystroke.
- One job at a time on the friend PC (`409` for a second job); control calls on a finished job return `409`.
- Connection fields: friend server URL + **Bearer token** (must match `remoteTypist.token` on the friend PC).
- UI has **one Prompt box only** (no Advanced JSON panel). The sender builds a Prompt-only job; the friend PC creates files/manifests and auto-detects setup/build/test.

---

## 5. Session shape on the friend PC

Default solving arc (unless the user disables `requireFailThenPass`):

1. **One deliberate typo** while typing, then catch and fix (`forceTypoOnce`).
2. **First verify must fail** (model leaves a real bug, or host forces a miss if it went green too early).
3. **Second verify succeeds** — green build + tests — then `job.done status=success`. Never succeed on the first verify pass.

---

## 6. Environment setup

Friend PC must be able to install dependencies, not only edit code:

- Job field `setup`: string or array of install commands (e.g. `"npm install"`).
- `options.autoSetup` default **true**: detect manifests and run matching installs. Detection for setup, build and test lives in `remote-extension/toolchains.js` and covers JS/TS, Python, Java/Kotlin (Maven, Gradle), Scala, C#/.NET, Go, Rust, C/C++ (CMake, Meson, Make), Swift, Dart, PHP, Ruby, Elixir, Haskell, Zig, Clojure, Erlang, OCaml, Crystal, Nim, Julia, D, Perl, R. Add new languages there, with a test in `remote-extension/test/toolchains.test.js`.
- Missing files and folders are created by hand in the Explorer (`createThroughExplorer`): New Folder / New File, the name typed with **OS-level** key presses (`humanInput.typeChar`), Enter. VS Code's own `type` command only reaches the editor and must not be used for the name box. If the entry does not appear, the filesystem API is the fallback.
- Blocks of 10+ lines are typed frame first, bodies after (`typing-plan.js` decides the order, `typeOutlined` types it). The buffer is reconciled to the exact expected text after every section — keep that, it is what makes any typing order safe.
- Generated code carries reviewer comments (short doc comment per public symbol, a brief "why" comment where needed); the plan's `commentary` and each step's `reason` explain design choices, not just actions.
- Explorer creation verifies the entry by **exact name** from a directory listing (never `existsSync`, which ignores case on some file systems), handles Caps Lock, removes a wrongly named empty entry it just created, and retries once. Do not let the API fallback run while a wrongly named entry is left behind.
- Some typing slips are left in and fixed in `reviewPendingTypos` before build/test. `opts._pendingReview` (file → intended text) is the single source of truth: every reconcile during typing must target the text *with* the pending slips, and every exit path (cancel, steer, error) must end with the files clean.
- Narration has two layers in `narration.js`: `storyline()` tells the session as one account (what and why, in order); the table below it covers the rest. In the UI, mechanics have weight 0 and are never shown. Keep new narration lines in that voice: a reason in every line, no status chips.
- Questions (`POST /api/job/{id}/ask`, UI **Ask**) are answered by `answerQuestion`: narration first, then `showHighlights` selects the lines. A running job owns the editor, so highlights wait for `drainHighlights` at its checkpoints. Asking never edits code; requirement changes go through steer.
- Stray toasts are hidden between actions (`dismissStrayToasts`). Never hide this extension's own automation notice, and do not claim to evaluate or answer other extensions' notifications — the API cannot read them.
- The UI paces narration to one update per 5–10 seconds (`queueNarration` / `pumpNarration` in `ui/app.js`): significant events in order, minor ones only as filler.
- Seed files back up any file they overwrite to `.remote-typist-backups/<jobId>/<path>`; if the backup fails, the original is left untouched. That folder is reserved — jobs cannot seed or edit into it.
- Live narration in the UI shows only the previous and current step. The friend-PC VS Code shows a robot status-bar icon (no text label) marking the session as automated; keep that automation marker.
- Each setup/build/test command runs exactly once, in the repo root; output is mirrored into the terminal tab.
- If build/test fails like a **missing environment** (module/toolchain not found), run setup **once more as recovery**, then retry verify.
- Emit `setup.start` / `setup.end` / `setup.skip` / `setup.recovery` with full narration.

---

## 7. Architecture map

| Path | Role |
|---|---|
| `remote-extension/` | Friend VS Code extension (listener, LLM, typing, mouse, setup/build/test) |
| `remote-extension/toolchains.js` | Language/toolchain detection (no VS Code dependency) |
| `remote-extension/typing-rhythm.js` | Inter-key timing model and neighbouring-key slips (no VS Code dependency) |
| `remote-extension/typing-plan.js` | Frame-first typing order for a block of code (no VS Code dependency) |
| `remote-extension/human-input.js` | OS mouse backends plus `planPath` (curved, eased cursor paths) |
| `remote-extension/test/` | `node --test` suites; `extension.test.js` stubs the `vscode` module |
| `local-sender/ui-server.js` + `ui/` | Control UI + Live narration (preferred operator surface) |
| `local-sender/sender.js` | CLI sender |
| `local-sender/chat-bridge.js` | Chat/agent bridge to start/steer + stream narration |
| `local-sender/narration.js` | EN/FR first-person narration |
| `local-sender/mock-server.js` | Protocol mock without friend PC |
| `local-sender/example-job.json` | Example job template |

Friend listener default: `127.0.0.1:8787` (reach via SSH tunnel).  
UI default: `http://127.0.0.1:8790`.  
Mock default: `8788` / token `test-token`.

---

## 8. Security

- Loopback by default; recommend SSH tunnel / VPN. Do not expose publicly.
- Shared **Bearer token** required; `CHANGE-ME` or an empty token is rejected by the listener.
- LLM API key stays in friend PC `SecretStorage` only; a job's `options.baseUrl` is ignored unless `remoteTypist.allowJobBaseUrl` is set, so a job cannot redirect the key.
- Edit paths sandboxed to repo root; without a pinned `repoRoot`, a job's `repo` must be inside the open workspace.
- `/health` reveals the repo path and model only to the token holder. The UI proxy accepts same-origin JSON requests only.
- Build/test/setup commands from the job **run as-is** (no command allowlist). Only trusted jobs.
- Missing build tools are installed automatically (`remoteTypist.autoInstallTools`, default on): failure output is matched in `toolchains.diagnoseMissingTools` and mapped to a **fixed** Debian package table in `toolchains.planToolInstall` — never to text from the job or the model. System installs use `sudo -n` only; never add code that reads, stores or types a sudo password. A blocked install is reported (`tools.install.blocked`) for the machine's owner to run.
- Every stage moves the real cursor: Explorer hover when surveying or creating files, editor click before edits, terminal click before commands (which are typed at the prompt), idle drift while waiting, and a scroll through the output after a failure. Explorer movement is hover-only — do not add clicks at fixed Explorer offsets.

---

## 9. Implementation constraints

- Keep stack plain **Node.js / CommonJS** unless the user asks otherwise.
- Do not add Korean back into repo files.
- Do not remove bilingual narration, steer/pause/resume, setup recovery, or the senior session arc without an explicit request.
- When explaining behavior to the user, prefer **complete first-person narration samples** over status-label summaries.
- When the user pastes a problem in chat and asks to run it: use friend API (or `chat-bridge.js`) if reachable; stream/report narration matching real events; be honest if `8787` is down and only mock is available.

---

## 10. Quick operator checklist

1. Friend: install extension, set API key, set token + `repoRoot`, open workspace.  
2. Network: `ssh -L 8787:127.0.0.1:8787 friend@host`.  
3. Local: `node local-sender/ui-server.js` → open `http://127.0.0.1:8790`.  
4. Same token → Prompt → **Start** → watch Live narration.  
5. Requirement change → edit Prompt → **Send now**.
