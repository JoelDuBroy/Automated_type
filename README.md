# Black Rabbit

> Formerly "Remote Typist". The VS Code extension's display name is now **Black Rabbit**
> (the internal id and all `remoteTypist.*` settings keys are unchanged). This is an
> **automated agent**: it edits VS Code with synthetic input — no human is at the keyboard.
> The friend PC's status bar shows a robot icon marking this, and the friend is aware the
> process is automated.

Your computer sends **only the problem and related context**.
Everything else runs in **VS Code on a friend's machine** (Linux Debian with an X11 session):

- open files,
- move the real cursor,
- delete the selected code,
- type character by character,
- occasionally backspace and retype,
- undo with `Ctrl+Z`,
- save,
- run build and tests in the terminal,
- read failures and fix them again.

Every step streams back to your computer as live events.

```
[Your PC]  sender.js  ──problem+context──▶  [Friend PC] VS Code extension
   ▲                                              │
   └────────── typing/build/test events ──────────┘
                    (LLM calls run entirely on the friend PC)
```

---

## 1. Requirements

### Friend computer
| Item | Notes |
|---|---|
| VS Code 1.90+ | Extension host includes Node 18+ (`fetch`) |
| Linux Debian + `xdotool` | Real cursor move/click/wheel. Install with `sudo apt-get install -y xdotool`; X11 session required |
| Windows (optional) | `user32.dll` backend is selected automatically |
| `remote-extension` folder | Install as a VS Code extension |
| LLM API key | OpenAI-compatible or OpenCode Console key. **Stored only on the friend PC** |
| Checked-out repository | Example: `/home/friend/Applications` or `C:\work\demo` |
| Build/test tools | Whatever the target language needs: `npm`, `dotnet`, JDK + `mvn`/`gradle`, `cmake`, `pytest`, `cargo`, `go`, etc. (section 4-3) |
| Network path | See section 3-1 |

### Your computer
| Item | Notes |
|---|---|
| Node.js 18+ | Built-in `fetch` |
| `local-sender/sender.js` | Sender client |
| Problem file + context | `example-job.json` or `--problem` + `--context` |

---

## 2. Friend PC setup

### 2-1. Install the extension

Copy the `remote-extension` folder here, then restart VS Code.

```text
%USERPROFILE%\.vscode\extensions\remote-typist\
```

On Linux:

```text
~/.vscode/extensions/remote-typist/
```

Or package as a VSIX and install that.

### 2-2. Register the API key (on the friend PC)

Command Palette → **Remote Typist: Set LLM API Key**

The key is stored in VS Code `SecretStorage` and is never sent to your computer.

**Default (NVIDIA NIM free Nemotron from build.nvidia.com):**

```jsonc
"remoteTypist.baseUrl": "https://integrate.api.nvidia.com/v1",
"remoteTypist.model": "nvidia/nemotron-3.5-lightning-30b-a3b"
```

1. Create an API key at https://build.nvidia.com/settings  
2. Command Palette → **Remote Typist: Set LLM API Key** → paste that NVIDIA key  
3. Optional smaller free model: `nvidia/nemotron-3.5-bolt-e4b`

To use OpenCode Console instead:

```jsonc
"remoteTypist.baseUrl": "https://opencode.ai/inference/openai/v1",
"remoteTypist.model": "anthropic/claude-sonnet-5-5"
```

**Anthropic (Claude) API key:**

```jsonc
"remoteTypist.baseUrl": "https://api.anthropic.com/v1",
"remoteTypist.model": "claude-opus-5-5"
```

This uses Anthropic's OpenAI-compatible endpoint. For that host the extension leaves out `temperature` and `response_format` (current Claude models reject both there) and allows a larger reply, since thinking counts toward the token limit. Other Claude model ids such as `claude-sonnet-5-5` or `claude-haiku-5-5` work the same way. Store the key (from platform.claude.com, starts with `sk-ant-`) with **Remote Typist: Set LLM API Key**. A key is only valid at the provider that issued it: an Anthropic key sent to the NVIDIA URL fails with `401 ... Invalid JWT serialization`.

To check a provider, key and model without the friend PC, run `scripts/llm-check.js` on any machine with Node. It sends the extension's real planning request with a small sample task and prints the finish reason, token usage and whether the reply is a valid plan. The key is read from the `REMOTE_TYPIST_LLM_KEY` environment variable and never printed:

```powershell
node .\scripts\llm-check.js --base-url https://api.anthropic.com/v1 --model claude-opus-5-5
```

A provider can also decline the planning request outright (`finish_reason=content_filter`, zero output tokens). The check script then repeats the request without the scripted-failure instructions and reports whether those are the reason. Those instructions (plant one bug on the first pass, keep that out of the commentary) are sent only when `options.requireFailThenPass` is on; a job with `"requireFailThenPass": false` sends a plain "solve the task" prompt.

If a model returns no text, the job now fails with the provider's reason (for example `finish_reason=length`, meaning its reasoning used the whole reply allowance) instead of `LLM did not return JSON`. In the `length` case the request is first retried once with double the allowance.

The deploy script can set both values for you (`-BaseUrl "https://api.anthropic.com/v1" -Model "claude-opus-5-5"`). Without those parameters a redeploy keeps whatever provider the friend PC already has.

**Gemini free key:**

```jsonc
"remoteTypist.baseUrl": "https://generativelanguage.googleapis.com/v1beta/openai",
"remoteTypist.model": "gemini-3.8-flash"
```

`baseUrl` / `model` live in settings; the key stays in `SecretStorage` on the friend PC. Job JSON `options.model` overrides the model. `options.baseUrl` is **ignored** unless the friend PC sets `"remoteTypist.allowJobBaseUrl": true`, because the API key is sent to that URL (the job gets an `options.ignored` event instead).

### 2-3. Settings checklist

```jsonc
{
  "remoteTypist.host": "127.0.0.1",
  "remoteTypist.port": 8787,
  "remoteTypist.token": "change-this-to-a-strong-secret",
  "remoteTypist.repoRoot": "/home/friend/Applications",
  "remoteTypist.typingDelayMs": 96,
  "remoteTypist.chunkChars": 1,
  "remoteTypist.humanize": true
}
```

- `token` must be changed. While it is empty or still `CHANGE-ME`, the listener rejects every request and VS Code shows a warning on startup.
- `repoRoot` pins the folder jobs may edit. If it is empty, a job's `repo` must be inside the folder open in VS Code.
- `typingDelayMs` / `chunkChars` are only starting values: the sender can change both while a job runs (section 4).
- `chunkChars: 1` means real character-by-character typing.
- `humanize: true` adds occasional backspace/retype/pauses.
- All build/test commands are approved. `commandAllowlist` was removed. Commands from the job run as-is — only send trusted jobs.
- One job runs at a time. A second `POST /api/job` gets `409` until the first finishes or is cancelled.

When the extension activates, the status bar shows `Remote Typist :8787`.

---

## 3. Network

The listener binds to `127.0.0.1` by default, so it is not reachable from outside. Use one of the options below.

### 3-1. SSH tunnel (recommended)

On your PC:

```powershell
ssh -L 8787:127.0.0.1:8787 friend@friend-host
```

Then `http://127.0.0.1:8787` on your PC forwards to the friend's VS Code listener.

### 3-2. Tailscale / VPN

Put both machines on the same Tailscale network, set `remoteTypist.host` to `0.0.0.0`, and connect to `http://<friend-ip>:8787`. Use a strong token.

> Do not expose this on the public internet. Even with a token, you increase the attack surface.

---

## 4. Run from your PC

### Option 0. Control UI (recommended)

```powershell
node .\local-sender\ui-server.js
```

Open **http://127.0.0.1:8790** — set friend server + token, edit the **Problem** box anytime, then **Start / Pause / Resume / Cancel**.

- **Prompt** — one box for the problem / requirement changes. **Start** begins; **Send now** (or `Ctrl+Enter`) immediately steers the friend PC.
- **Typing speed** — a slider (ms per key) and a characters-per-keystroke box. They set the speed of the next job and, while a job runs, change the friend PC's speed from its next keystroke.
- **Pause / Resume** — stop at the next safe point and continue from the same place.
- **Ask** — put a question about the project in the Prompt box and click Ask. Nothing in the code changes. The answer comes back as narration, and the friend PC opens the file it refers to and highlights the lines (up to three places). It works while a job runs and after it has finished; during a job the highlights are shown at the next pause between edits, because the job is using the editor. Use **Send now** instead when the requirement itself changes — after a requirement change the affected existing code is highlighted before it is edited.
- **Scripted steps** — two checkboxes, both on by default: *Scripted first failure* (`requireFailThenPass`: the first build/test run fails once, then the fix passes) and *Scripted typo* (`forceTypoOnce`). They are read when a job starts, so they are locked while one runs and apply to the next job. With the first one off, the job finishes on its first passing run and the "leave a bug" instructions are not sent to the model.
- No Advanced panel: the friend PC creates files and auto-detects setup/build/test from the repo (see section 4-3 for languages).
- Live narration shows **EN** and **FR** side by side, and displays only the **previous and current** step (not the whole scrolling history).
- The narration is one continuous account, in the order the work happens: read the project → the approach and why → each file and the decision behind it → the frame, then the bodies → reading the code back → build → tests → what the result means. Mechanics (cursor moves, clicks, keystroke counts, saves) are not narrated.
- The narration advances once every **5–10 seconds**, so each update can be read. Updates that explain something (the plan and its reasoning, the section being written, a result, a failure) are shown in order; minor ones (cursor moves, typing progress) only fill a silence. State and buttons still react immediately. In a burst of activity the oldest non-critical update is dropped rather than letting the feed fall behind the friend PC.
- The control UI header is an **icon only** (no product-name text). The page title and the icon's accessible label are "Black Rabbit".

Live steer API (immediate control):

```text
POST /api/job/{jobId}/steer
{ "problem": "optional full brief", "prompt": "requirement change right now" }
```

Question API (allowed during and after a job; the reply's `events` number is where to resume the event stream with `?since=` to read only the answer):

```text
POST /api/job/{jobId}/ask
{ "question": "Why does slugify return an empty string for non-strings?" }

GET /api/job/{jobId}/events?since=42
```

Events: `question.received`, `answer` (the text), `answer.highlight` (path, startLine, endLine, note) for each place pointed at, then `answer.done`.

Live speed API (takes effect on the next keystroke; values are clamped to 1–2000 ms and 1–500 characters):

```text
POST /api/job/{jobId}/options
{ "typingDelayMs": 40, "chunkChars": 2 }
```

From the CLI:

```powershell
node .\local-sender\chat-bridge.js --server http://127.0.0.1:8787 --token SECRET --job-id job-... --delay 40 --chunk 2
```


### Option A. JSON job file (CLI)

Edit `example-job.json` with the problem, file contents, and build/test commands.

```powershell
node .\local-sender\sender.js `
  --server http://127.0.0.1:8787 `
  --token change-this-to-a-strong-secret `
  --job .\local-sender\example-job.json
```

Leave `repo` empty to use `remoteTypist.repoRoot` on the friend PC.

Environment setup:

- Put an explicit install command in the job: `"setup": "npm install"` (string or array).
- Or leave it empty with `options.autoSetup: true` (default) — the friend PC detects `package.json`, `requirements.txt`, `Cargo.toml`, `go.mod`, etc. and runs the matching install.
- If build/test still fails like a missing toolchain/module, setup runs once more as recovery, then verify is retried.

Missing build tools (compiler, `mvn`, `cmake`, `pytest`, …):

- When a setup, build or test command fails, the friend PC reads the output for "tool is missing" messages — the shell's `mvn: not found`, CMake's `No CMAKE_CXX_COMPILER could be found`, `JAVA_HOME is not set`, `No module named pytest`, and similar.
- Each missing tool is looked up in a fixed table of Debian packages (`remote-extension/toolchains.js`) and installed with `sudo -n apt-get install -y …`, then dependency setup and the failed command run again. Each tool is attempted once per job.
- `sudo -n` never prompts. If sudo needs a password, the install stops and a `tools.install.blocked` event shows the exact command for the PC's owner to run in a terminal. The extension never sees or types a password. To let installs run unattended, the owner can choose to allow passwordless `apt-get` for their user in sudoers — that is their decision to make on their machine.
- Python on Debian refuses system-wide `pip install` (`externally-managed-environment`). In that case a project `.venv` is created, and from then on setup and tests use `.venv/bin/python`.
- Tools Debian does not package (.NET SDK, Swift, Dart/Flutter, Zig, Julia, Deno, Bun, sbt, …) are not installed automatically; a `tools.missing` event names them with a hint.
- Turn the whole behaviour off on the friend PC with `"remoteTypist.autoInstallTools": false`.

### Option B. Problem file + context directory

```powershell
node .\local-sender\sender.js `
  --server http://127.0.0.1:8787 `
  --token change-this-to-a-strong-secret `
  --problem .\problem.md `
  --context .\src `
  --repo "/home/friend/Applications" `
  --build "npm run build" `
  --test "npm test" `
  --rounds 5
```

You can pass `--context` more than once. If omitted, the problem file's directory is used.

Dry-run (print the job without sending):

```powershell
node .\local-sender\sender.js --job .\local-sender\example-job.json --dry-run
```

While a job runs, narration is **first-person senior voice in English and French** (UI columns, or `EN` / `FR` lines in the CLI).

CLI keys:

- **Ctrl+C** — pause; press **Ctrl+C** again to resume from the same point
- **Ctrl+Break** (Windows) — cancel the job at the next safe point

Example CLI output:

```text
→ sending problem with 3 context file(s) to http://127.0.0.1:8787
12:03:11  EN  I've pulled the problem onto /home/friend/Applications — starting the session.
12:03:11  FR  J'ai chargé le problème dans /home/friend/Applications — je démarre la session.
12:03:13  EN  Typo — I hit "x" instead of "d" in src/calc.js. Catching it.
12:03:13  FR  Faute de frappe — j'ai tapé « x » au lieu de « d » dans src/calc.js. Je corrige.
```

Session shape: one deliberate typo while typing, at least one failed run/test pass, then a rewrite that lands green.
---

## 4-1. Full flow without a friend PC

The mock server replays the extension event flow (typing → build ok → test fail → undo → retry → success).

```powershell
# Terminal 1
node .\local-sender\mock-server.js

# Terminal 2
node .\local-sender\sender.js --server http://127.0.0.1:8788 --token test-token --job .\local-sender\example-job.json
```

Unit tests (no VS Code or second machine needed — the extension tests stub the `vscode` module):

```powershell
node --test .\local-sender\test\sender.test.js
```

```powershell
node --test .\remote-extension\test\toolchains.test.js .\remote-extension\test\extension.test.js .\remote-extension\test\typing-rhythm.test.js .\remote-extension\test\mouse-path.test.js .\remote-extension\test\typing-plan.test.js .\remote-extension\test\editor-typing.test.js
```

Expected: 7 sender tests and 99 extension tests pass; the mock scenario ends with `job.done status=success` and exit code `0`.

Pause / resume / cancel mid-run:

```text
POST /api/job/{jobId}/pause
POST /api/job/{jobId}/resume
POST /api/job/{jobId}/cancel
```

Pause holds at the next safe point (between keystrokes, steps, seed files and commands); a command that is already running finishes first. Cancel stops a running command and finishes with `job.done status=failed (Cancelled by request.)`. All control calls return `409` once a job has finished.

---

## 4-2. Real mouse cursor, scroll, and irregular typing

`remote-extension/human-input.js` drives the **real OS cursor** on the friend PC — not a fake on-screen cursor. The backend is chosen by OS.

| OS | Backend | Features |
|---|---|---|
| **Linux Debian** | `xdotool` | `mousemove`, `click 1`, `click 4/5` (wheel), `getwindowgeometry`, `windowactivate` |
| Windows | PowerShell + `user32.dll` | `SetCursorPos`, `mouse_event`, `GetWindowRect`, `SetForegroundWindow` |

Debian setup:

```bash
sudo apt-get update
sudo apt-get install -y xdotool
echo $DISPLAY   # must be an X11 session; Wayland-only needs a different backend (e.g. ydotool)
```

Behavior:

- Before editing: **560–1800ms hesitation** by default (12% chance of an extra 400–1200ms) → bring VS Code to the front → glide to the editor → click → wheel-scroll to the target line if needed
- The VS Code window is re-measured before every move, so moving or resizing it mid-job is safe. If the window cannot be found, mouse actions are skipped rather than clicking at a stale position.
- Each mouse move is planned in Node (`planPath` in `human-input.js`) and sent as one batch — one `xdotool` invocation on Linux, one `PATH` command to the PowerShell helper on Windows.
- While typing: rare small drifts of the cursor; occasional slips that are backspaced and retyped
- Before build/test: move to the terminal area → click → the command is typed at the prompt key by key (same rhythm and live speed as the editor; commands over 160 characters appear at once, like a paste) → run
- While a command runs, or while the plan is being worked out, the cursor shifts a little every few seconds instead of sitting frozen
- After a failed command: move to the terminal, wheel-scroll back through the output, scroll down again
- Surveying the project: the cursor moves over the Explorer tree (hover only — it does not click there, since a click at a fixed offset could open the wrong file)
- Creating a file: done by hand in the Explorer. For each folder that does not exist yet, **New Folder** → the name typed with real key presses → Enter; then **New File** → name → Enter. The name box is reached with OS-level key presses (`xdotool` / `SendKeys`), because VS Code's own `type` command only reaches the editor. What appears is checked by exact name. If Caps Lock is on it is switched off first (and restored afterwards); if the name still comes out in the wrong case, the wrongly named empty entry is removed, Caps Lock is flipped and the name is typed once more. Only an empty file or folder that this step itself just created is ever removed. If the entry still does not appear (no OS input backend, Wayland, focus elsewhere), the file is created directly instead and the narration says so. `"remoteTypist.explorerFileCreation": false` turns this off.
- Pop-up notifications: between actions, toasts that sit over the work are hidden (`notifications.hideToasts`). They stay listed under the bell icon. An extension cannot read another extension's notification or tell whether one is showing, so it cannot judge whether one matters or answer it — that remains with the person at the machine. This extension's own "automated agent" notice is never hidden. `"remoteTypist.dismissNotifications": false` turns this off.
- Saving and undo are keyboard actions (`Ctrl+S`, `Ctrl+Z`), so the mouse does not move for those

Cursor movement (`planPath`):

- the route is a gentle Bézier arc rather than a straight line, different on every move
- speed eases in and out (minimum-jerk profile), with a slightly longer approach to the target
- duration grows with the logarithm of distance: roughly 0.3s for a short hop, 0.7–0.9s across the screen
- long moves sometimes overshoot by a few pixels and settle back
- the start point is read from the OS each time, so a cursor moved by hand is picked up correctly
- `remoteTypist.mouse.speed` scales it (1 = default, 2 = twice as fast)

Writing order (`remote-extension/typing-plan.js`) — a block of 10 lines or more is not typed top to bottom:

- first the frame: imports, declarations, the signatures of functions and classes and their closing lines, with the bodies still empty
- then each body is filled in under its signature; a large body (a class) gets the same treatment one level down, member signatures first
- it works from indentation, so it is the same for JavaScript/TypeScript, Java, Kotlin, C#, C++, Go, Rust and Python
- short edits, and jobs with `"outlineFirst": false`, are typed straight through
- while typing, what the editor adds by itself is taken into account: auto-indentation that already matches is not typed twice, and an auto-inserted closing brace is stepped over rather than duplicated
- the final text is always exactly what was planned, whatever the order

Typing rhythm (`remote-extension/typing-rhythm.js`) — the time between two keys depends on both keys:

- alternating hands is quick, the same finger on two keys is slow, frequent letter pairs are quick
- capitals and shifted symbols cost more (Shift), digits and punctuation slightly more
- indentation after a newline arrives fast
- every interval has log-normal jitter, and overall pace drifts slowly up and down
- hesitations before some words, a longer pause at the start of a line, the longest after a blank line, and an occasional stop to think
- about 1 in 80 mid-word letters lands on the neighbouring key; one or two more letters may follow before it is backspaced and retyped (letters only, so brackets and auto-indent are never involved)
- roughly a third of those slips are not caught on the spot: the wrong letter stays in the file (at most two per typing pass). Before the build or tests run, the code is read back — each leftover is scrolled to, selected and retyped — so nothing is ever run with a typing slip in it. A file with leftovers is also read back before it is edited again. If the job is cancelled or steered, the files are simply put right. `"deferTypos": false` in the job options makes every slip get fixed immediately

Every interval scales with `typingDelayMs`, so the speed slider moves the whole rhythm. Averaged over code, one key takes about 1.3× `typingDelayMs` (the earlier model averaged about 2×, so the same setting now types somewhat faster). The same text typed twice does not share the same rhythm, and the final buffer is still reconciled to the exact intended text.

Related settings:

```jsonc
{
  "remoteTypist.humanInput.enabled": true,
  "remoteTypist.mouse.editorOffsetX": 360,
  "remoteTypist.mouse.editorOffsetY": 220,
  "remoteTypist.mouse.explorerOffsetX": 120,
  "remoteTypist.mouse.explorerOffsetY": 220,
  "remoteTypist.mouse.terminalRatio": 0.72,
  "remoteTypist.mouse.speed": 1,
  "remoteTypist.mouse.decisionMinMs": 560,
  "remoteTypist.mouse.decisionMaxMs": 1800,
  "remoteTypist.humanize": true,
  "remoteTypist.chunkChars": 1
}
```

If the VS Code window layout differs, adjust `editorOffsetX/Y` and `terminalRatio`. On your PC you see the real cursor actions as `mouse.move`, `mouse.click`, and `mouse.scroll` events.

---

## 4-3. Supported languages

When a job does not name its own `setup` / `build` / `test`, the friend PC inspects the repo (`remote-extension/toolchains.js`) and picks commands from the manifest it finds. The toolchain itself (JDK, .NET SDK, Go, a C++ compiler, …) must already be installed on the friend PC.

| Language | Detected from | Setup | Build | Test |
|---|---|---|---|---|
| JavaScript / TypeScript | `package.json` (+ lockfile → npm, pnpm, yarn, bun) | `<pm> install` | `build` script, else `npx tsc --noEmit` | `test` script |
| Deno | `deno.json` | — | `deno task build` if defined | `deno test` |
| Python | `requirements.txt`, `pyproject.toml`, `setup.py`, `Pipfile` (pip, poetry, uv, pipenv) | install via the detected manager | — | `pytest -q` when tests exist |
| Java / Kotlin | `pom.xml` (Maven, `mvnw` if present) | — | `mvn -q -B -DskipTests compile` | `mvn -q -B test` |
| Java / Kotlin | `build.gradle(.kts)` (Gradle, `gradlew` if present) | — | `gradle build -x test` | `gradle test` |
| Scala | `build.sbt` | — | `sbt -batch compile` | `sbt -batch test` |
| C# / F# / VB (.NET) | `.sln`, `.csproj`, `.fsproj`, `.vbproj` | `dotnet restore` | `dotnet build` | `dotnet test` when a test project exists |
| Go | `go.mod` | `go mod download` | `go build ./...` | `go test ./...` |
| Rust | `Cargo.toml` | `cargo fetch` | `cargo build` | `cargo test` |
| C / C++ | `CMakeLists.txt` | — | `cmake -S . -B build && cmake --build build` | `ctest` when tests are declared |
| C / C++ | `meson.build` | — | `meson setup build && meson compile -C build` | `meson test -C build` |
| C / C++ / anything | `Makefile` | — | `make` | `make test` / `make check` if the target exists |
| Swift | `Package.swift` | `swift package resolve` | `swift build` | `swift test` |
| Dart / Flutter | `pubspec.yaml` | `dart`/`flutter pub get` | `analyze` | `test` |
| PHP | `composer.json` | `composer install` | — | `composer test` or PHPUnit |
| Ruby | `Gemfile` | `bundle install` | — | `rspec` or `rake test` |
| Elixir | `mix.exs` | `mix deps.get` | `mix compile` | `mix test` |
| Haskell | `stack.yaml` / `.cabal` | — | `stack build` / `cabal build` | `stack test` / `cabal test` |
| Zig | `build.zig` | — | `zig build` | `zig build test` |
| Clojure | `deps.edn` / `project.clj` | `clojure -P` / `lein deps` | `lein compile` | `clojure -M:test` / `lein test` |
| Erlang | `rebar.config` | `rebar3 get-deps` | `rebar3 compile` | `rebar3 eunit` |
| OCaml | `dune-project` | — | `dune build` | `dune test` |
| Crystal | `shard.yml` | `shards install` | `shards build` | `crystal spec` |
| Nim | `*.nimble` | `nimble install -d -y` | `nimble build -y` | `nimble test -y` |
| Julia | `Project.toml` (Julia keys) | `Pkg.instantiate()` | — | `Pkg.test()` |
| D | `dub.json` / `dub.sdl` | `dub fetch` | `dub build` | `dub test` |
| Perl | `cpanfile` / `Makefile.PL` / `Build.PL` | `cpanm --installdeps .` | — | `prove -l t` |
| R | `DESCRIPTION` (package) | `remotes::install_deps` | `R CMD build .` | `testthat::test_local()` |

The first toolchain that yields a build or test command drives verification; install commands from every detected toolchain run during setup. For anything not listed, or to override detection, put explicit `setup` / `build` / `test` commands in the job. The planner is told which toolchain and commands were detected, and source files for all of these languages are included in the snapshot it reads.

---

## 5. How it works

1. **Send**: Your PC `POST`s `/api/job` with the problem, files, and commands. Content stays in friend-PC memory.
2. **Seed files**: The friend PC writes the provided files into the repository, backing up any file it would overwrite (see section 6).
3. **Plan**: The friend PC calls the LLM. The model returns a list of **small edit steps**, not a whole-file rewrite.
4. **Type**: For each step in VS Code:
   - if the file is missing, create it in the Explorer (New Folder / New File, name typed with OS-level key presses, Enter), falling back to the filesystem API if that does not take,
   - open the file,
   - select a range and `deleteLeft`,
   - type the replacement character by character,
   - probabilistically backspace → retype and short pauses,
   - on a failed round, `editor.action.undo`.
5. **Reconcile**: Auto-indent can drift; after typing, the buffer is compared to the intended text and quietly corrected if needed. It still looks human-typed; the result is exact.
6. **Verify**: Build and test each run **once**, in the repo root; the command and its output are mirrored into a `Remote Typist — build/test` terminal tab and captured for the next round.
7. **Retry**: Failures feed back to the LLM for undo → retry, up to `maxRounds`.
8. **Observe**: Every step streams to your PC over SSE.

---

## 6. Security

- The listener uses loopback by default. Put it behind SSH tunnel / VPN.
- Change the `Bearer` token. The default `CHANGE-ME` (or an empty token) is rejected outright, and tokens are compared in constant time.
- `/health` without the token only answers `{ ok: true }`; the repo path and model are shown to the token holder only.
- API keys stay in SecretStorage on the friend PC. They are sent only to the friend PC's own `remoteTypist.baseUrl`; a job cannot redirect them unless `remoteTypist.allowJobBaseUrl` is turned on.
- Edit paths are sandboxed to the repo root (`..` and absolute escapes blocked). Without a pinned `repoRoot`, a job can only choose a folder inside the open workspace.
- The control UI on `:8790` only accepts requests from its own page (Host/Origin check, JSON bodies only), so another site open in the same browser cannot use it as a proxy.
- Seed files sent with a job (`files`) overwrite files of the same path on the friend PC. Before the first overwrite, the original is copied to `.remote-typist-backups/<jobId>/<path>` in the repo; if that backup cannot be written, the file is **not** overwritten. Keep the repo under version control as well.
- Warning: build/test command allowlisting (`commandAllowlist`) was removed. **Every command in the job runs.** Only send trusted jobs.
- The event stream may include test output; do not share streams that contain sensitive logs.

---

## 6-1. Demo disclosure (required)

The cursor motion, typing rhythm, scripted typo and deliberately failed first check are **demo choreography for a consenting audience**. Anyone watching the screen must be told it is automated:

- The VS Code status bar shows `$(robot) AUTOMATED · Remote Typist :8787`.
- On activation, an information pop-up says an automated agent — not a human — is editing the workspace.
- Every job emits a `demo.notice` event; the local sender prints it as `NOTICE`.
- The local sender also prints `AUTOMATED DEMO — ... No human is at the keyboard.` before sending.

Do not use this to make an interviewer, employer, client, or monitoring software believe a person is typing live. If you record or share the screen, keep a caption stating it is an automated demo.

---

## 7. Tunables

| Option | Where | Meaning |
|---|---|---|
| `typingDelayMs` | extension settings / job.options / **live** (`/options`, UI slider) | Base delay per character (ms) |
| `chunkChars` | extension settings / job.options / **live** (`/options`, UI box) | 1 = one char at a time; larger ≈ paste-like |
| `humanize` | extension settings / job.options | Backspace / retype / pauses |
| `maxRounds` | job.options | Max fix rounds |
| `baseUrl` | extension settings (job.options only with `allowJobBaseUrl`) | OpenAI-compatible API base. NVIDIA NIM: `https://integrate.api.nvidia.com/v1` |
| `model` | extension settings / job.options | Model id (NVIDIA free: `nvidia/nemotron-3.5-lightning-30b-a3b`) |
| `repo` | job | Absolute path on the friend PC. Empty → workspace / `repoRoot` |

---

## 8. Limits

- If the LLM does not produce a clean patch in one shot, more rounds (and token cost) are needed.
- Human-looking typing is presentation. The real senior-engineer pattern is **small reversible changes + a verify loop**.
- If the VS Code window is in the background, you may not see the typing animation, but edits still run. Bring the window to the front to watch.
