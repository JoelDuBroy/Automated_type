/*
 * Remote Typist — VS Code extension (friend's computer)
 *
 * DEMO MODE: every edit, cursor move and keystroke below is synthetic and is
 * produced by an LLM agent. No human is at the keyboard. The observer has
 * consented and is told via the status bar, activation notice and demo.notice
 * event. The scripted typo / first failed check are demo content, not evidence
 * of a human at work; do not present them as such.
 *
 * Responsibilities (ALL of these run on the friend's machine):
 *   1. Listen for an authenticated job from your computer.
 *   2. Write the supplied context files into the local repository.
 *   3. Ask an LLM (key stays on this machine) for a sequence of SMALL edits.
 *   4. Apply each edit by actually typing into VS Code:
 *      - select a range, delete it visibly,
 *      - type the replacement character by character with delays,
 *      - occasionally backspace and retype,
 *      - save, and silently reconcile with the exact intended text.
 *   5. Run build and test commands in a real VS Code terminal, capture output.
 *   6. Stream every step back to your computer as events.
 */

const vscode = require("vscode");
const http = require("http");
const crypto = require("crypto");
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const HumanInput = require("./human-input");
const toolchains = require("./toolchains");
const { TypingRhythm, adjacentKey } = require("./typing-rhythm");
const { planOutline } = require("./typing-plan");

const SECRET_KEY = "remoteTypist.llmApiKey";
const MAX_BODY_BYTES = 12 * 1024 * 1024;
const MAX_FINISHED_JOBS = 20; // finished job records kept for late event readers
const LLM_TIMEOUT_MS = 300_000; // models that reason before answering can take minutes
const DEFAULT_BASE_URL = "https://integrate.api.nvidia.com/v1";
// Tokens that ship as documentation placeholders never authenticate.
const PLACEHOLDER_TOKENS = new Set(["", "CHANGE-ME"]);

let context;
let server;
let statusBar;
let activeJobId = null; // one job at a time: there is only one editor and one mouse
const jobs = new Map(); // jobId -> { status, events: [], problem, opts, liveOptions }
const subscribers = new Map(); // jobId -> Set<res>
const cancelled = new Set(); // jobId values that should stop at the next safe point
const paused = new Set(); // jobId values waiting for resume
const interrupted = new Set(); // jobId values that must drop current work and re-plan now
let humanInput; // real OS mouse/keyboard helper, created on activation
let cachedRect = null; // VS Code window rectangle on the friend's desktop

/** Block at a safe point until the local sender resumes (or cancels / steers). */
async function waitIfPaused(jobId) {
  while (paused.has(jobId) && !cancelled.has(jobId) && !interrupted.has(jobId)) {
    await sleep(120);
  }
}

function shouldStopWork(jobId) {
  return cancelled.has(jobId) || interrupted.has(jobId);
}

function consumeSteer(jobId) {
  const record = jobs.get(jobId);
  if (!record || !record.pendingSteer) return null;
  const steer = record.pendingSteer;
  record.pendingSteer = null;
  interrupted.delete(jobId);
  return steer;
}

/* ------------------------------------------------------------------ */
/* configuration helpers                                              */
/* ------------------------------------------------------------------ */

function cfg() {
  return vscode.workspace.getConfiguration("remoteTypist");
}

function repoRoot() {
  const configured = cfg().get("repoRoot", "");
  if (configured) return path.resolve(configured);
  const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  return folder ? folder.uri.fsPath : process.cwd();
}

// An administrator-configured repoRoot always wins; a job may only propose a
// root when the extension has not pinned one.
function effectiveRoot(requested) {
  const configured = cfg().get("repoRoot", "");
  if (configured) return path.resolve(configured);
  if (!requested) return repoRoot();
  // Without a pinned root, a job may only pick a folder inside the open workspace.
  const wanted = path.resolve(requested);
  const folders = (vscode.workspace.workspaceFolders || []).map((folder) => folder.uri.fsPath);
  const inside = folders.some((folder) => {
    const rel = path.relative(folder, wanted);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  });
  if (!inside) {
    throw new Error(
      `Job repo "${requested}" is outside the open workspace. Open that folder in VS Code or set remoteTypist.repoRoot on the friend PC.`
    );
  }
  return wanted;
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function isFinished(record) {
  return !!record && (record.status === "success" || record.status === "failed");
}

/** Drop the oldest finished jobs so event history does not grow without bound. */
function pruneJobs() {
  const finished = [...jobs.entries()].filter(([, record]) => isFinished(record));
  while (finished.length > MAX_FINISHED_JOBS) {
    const [id] = finished.shift();
    const set = subscribers.get(id);
    if (set) {
      for (const res of set) {
        try { res.end(); } catch (_) { /* already closed */ }
      }
    }
    subscribers.delete(id);
    jobs.delete(id);
  }
}

/**
 * Apply a speed change sent from the operator's machine. Takes effect on the
 * next keystroke because the typing loop re-reads these values every time.
 */
function applyLiveOptions(record, patch) {
  const applied = {};
  if (patch && patch.typingDelayMs !== undefined) {
    const value = clampNumber(patch.typingDelayMs, 1, 2000, NaN);
    if (Number.isFinite(value)) applied.typingDelayMs = Math.round(value);
  }
  if (patch && patch.chunkChars !== undefined) {
    const value = clampNumber(patch.chunkChars, 1, 500, NaN);
    if (Number.isFinite(value)) applied.chunkChars = Math.floor(value);
  }
  record.liveOptions = Object.assign(record.liveOptions || {}, applied);
  if (record.opts) Object.assign(record.opts, applied);
  return applied;
}

function jitter(base) {
  return Math.max(1, Math.round(base * (0.55 + Math.random() * 0.9)));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// The typing rhythm model lives in typing-rhythm.js (pure, unit-tested).

/** Cursor speed multiplier from settings (1 = default pace). */
function mouseSpeed() {
  return clampNumber(cfg().get("mouse.speed", 1), 0.2, 5, 1);
}

function normalize(s) {
  return String(s).replace(/\r\n/g, "\n");
}

function safeRelative(filePath, root) {
  const base = path.resolve(root);
  const absolute = path.resolve(base, filePath);
  const rel = path.relative(base, absolute);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Path outside repository is not allowed: ${filePath}`);
  }
  return rel.split(path.sep).join("/");
}

/* ------------------------------------------------------------------ */
/* real mouse movement / scrolling                                    */
/* ------------------------------------------------------------------ */

function editorPoint() {
  if (!cachedRect) return null;
  return {
    x: cachedRect.left + cfg().get("mouse.editorOffsetX", 360),
    y: cachedRect.top + cfg().get("mouse.editorOffsetY", 220),
  };
}

function terminalPoint() {
  if (!cachedRect) return null;
  const ratio = cfg().get("mouse.terminalRatio", 0.72);
  return {
    x: cachedRect.left + (cachedRect.right - cachedRect.left) * 0.5,
    y: cachedRect.top + (cachedRect.bottom - cachedRect.top) * ratio,
  };
}

/** Entry names in a folder, exactly as stored (a missing folder is empty). */
function listNames(dirAbs) {
  try {
    return fs.readdirSync(dirAbs);
  } catch (_) {
    return [];
  }
}

/**
 * Wait until `dirAbs` contains an entry called exactly `name`. The listing is
 * compared rather than asking "does this path exist", so a name that differs
 * only in capitals never counts — also on file systems that ignore case.
 */
async function waitForName(dirAbs, name, timeoutMs) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (listNames(dirAbs).includes(name)) return true;
    await sleep(120);
  }
  return listNames(dirAbs).includes(name);
}

/**
 * Remove an entry this extension has just created by mistake (wrong name).
 * Only ever an empty file or an empty folder: anything with content is left alone.
 */
async function removeEmptyStray(abs) {
  try {
    const open = vscode.window.activeTextEditor && vscode.window.activeTextEditor.document;
    if (open && open.uri && open.uri.fsPath === abs) {
      await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    }
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) {
      if (fs.readdirSync(abs).length === 0) fs.rmdirSync(abs);
    } else if (stat.size === 0) {
      fs.unlinkSync(abs);
    }
  } catch (_) { /* already gone, or not ours to touch */ }
}

/**
 * Create `rel` the way it is done by hand in the Explorer: for each folder
 * that does not exist yet, New Folder → type its name → Enter; then New File
 * → type the name → Enter.
 *
 * The name is typed with real OS key presses (humanInput.typeChar), because
 * the editor's "type" command never reaches the Explorer's name box. That
 * needs the OS input backend and VS Code in front; without it, or if the entry
 * does not appear, this returns false and the caller creates the file through
 * the filesystem API instead.
 *
 * Returns true when the file now exists and was created through the Explorer,
 * or "stopped" when the job was cancelled or steered mid-way.
 */
async function createThroughExplorer(posixRel, root, opts, bus) {
  if (!humanInput || !humanInput.enabled) return false;
  if (cfg().get("explorerFileCreation", true) === false) return false;

  const segments = posixRel.split("/");
  const rhythm = new TypingRhythm(opts.typingDelayMs || cfg().get("typingDelayMs", 96), opts.humanize);
  // If the keys ever land in an open document instead of the name box, it can be put back.
  const active = vscode.window.activeTextEditor && vscode.window.activeTextEditor.document;
  const versionBefore = active ? active.version : 0;
  let capsToggled = false; // Caps Lock was on and has been switched off for the typing

  try {
    await humanInput.focus(); // OS key presses go to the focused window: make that VS Code
    await vscode.commands.executeCommand("workbench.view.explorer");

    // With Caps Lock on, a typed "main.py" arrives as "MAIN.PY". Switch it off first; it is restored at the end.
    if ((await humanInput.capsLock()) === true) {
      await humanInput.toggleCapsLock();
      capsToggled = true;
    }

    for (let depth = 0; depth < segments.length; depth++) {
      const isFile = depth === segments.length - 1;
      const name = segments[depth];
      const targetAbs = path.join(root, ...segments.slice(0, depth + 1));
      const targetRel = segments.slice(0, depth + 1).join("/");
      const parentAbs = path.dirname(targetAbs);
      if (listNames(parentAbs).includes(name)) continue; // folder already there

      let created = false;
      for (let attempt = 0; attempt < 2 && !created; attempt++) {
        if (opts.jobId) {
          await waitIfPaused(opts.jobId);
          if (shouldStopWork(opts.jobId)) return "stopped";
        }
        const namesBefore = new Set(listNames(parentAbs));

        // Select where the new entry goes: the parent folder, or nothing at all for the project root.
        await vscode.commands.executeCommand("workbench.files.action.focusFilesExplorer");
        if (depth === 0) {
          await vscode.commands.executeCommand("list.clear");
        } else {
          await vscode.commands.executeCommand("revealInExplorer", vscode.Uri.file(parentAbs));
        }
        await sleep(240 + Math.round(Math.random() * 200));
        await mouseToExplorer(bus, isFile ? `new file ${name}` : `new folder ${name}`);

        // New File / New Folder opens the name box in the tree.
        await vscode.commands.executeCommand(isFile ? "explorer.newFile" : "explorer.newFolder");
        await sleep(380 + Math.round(Math.random() * 240));
        bus({ type: isFile ? "file.create.naming" : "folder.create.naming", path: targetRel, name, via: "explorer" });

        for (let i = 0; i < name.length; i++) {
          if (opts.jobId && shouldStopWork(opts.jobId)) {
            await humanInput.key("Escape");
            return "stopped";
          }
          await humanInput.typeChar(name[i]);
          await sleep(rhythm.delayFor(name[i], name[i + 1]));
        }
        await sleep(220 + Math.round(Math.random() * 260));
        await humanInput.key("Return"); // confirm the name

        // Check what actually appeared: the name must match exactly, capitals included.
        created = await waitForName(parentAbs, name, 2500);
        if (created) break;

        // Something else was created instead (wrong capitals, a partial name). It must not be
        // left behind next to the real file, so it is removed before trying again.
        await humanInput.key("Escape");
        const strays = listNames(parentAbs).filter((entry) => !namesBefore.has(entry));
        for (const stray of strays) await removeEmptyStray(path.join(parentAbs, stray));
        const wrongCase = strays.find((entry) => entry.toLowerCase() === name.toLowerCase());
        bus({ type: "file.create.retry", path: targetRel, name, typedAs: wrongCase || strays[0] || "" });
        if (attempt === 0 && wrongCase) {
          // The keyboard is producing the other case: flip Caps Lock and type the name again.
          await humanInput.toggleCapsLock();
          capsToggled = !capsToggled;
        }
      }
      if (!created) throw new Error(`the Explorer did not create ${targetRel}`);
      if (!isFile) bus({ type: "folder.create.done", path: targetRel });
      await sleep(200 + Math.round(Math.random() * 200));
    }
    return true;
  } catch (err) {
    // Stray key presses in a document are undone by going back to what is on disk
    // (every step saves, so nothing of value is unsaved at this point).
    try {
      if (active && active.version !== versionBefore) {
        await vscode.window.showTextDocument(active);
        await vscode.commands.executeCommand("workbench.action.files.revert");
      }
    } catch (_) { /* best effort */ }
    bus({ type: "file.create.fallback", path: posixRel, note: String(err && err.message ? err.message : err) });
    return false;
  } finally {
    // Leave the keyboard as it was found.
    if (capsToggled) {
      try { await humanInput.toggleCapsLock(); } catch (_) { /* best effort */ }
    }
  }
}

/**
 * Make sure `rel` exists before it is opened for typing.
 *
 * With the OS input backend available the file (and any missing folders) is
 * created by hand in the Explorer — see createThroughExplorer. Otherwise, or
 * if that does not work, it is created through the workspace filesystem API
 * and revealed in the Explorer tree.
 */
async function createFileVisibly(rel, root, opts, bus) {
  const posixRel = rel.split(path.sep).join("/");
  const abs = path.join(root, posixRel.split("/").join(path.sep));
  const uri = vscode.Uri.file(abs);
  try {
    await vscode.workspace.fs.stat(uri);
    return { created: false };
  } catch (_) { /* missing — create it */ }

  const baseName = path.posix.basename(posixRel);
  bus({ type: "file.create.start", path: posixRel, name: baseName });

  try {
    if (opts.jobId) {
      await waitIfPaused(opts.jobId);
      if (shouldStopWork(opts.jobId)) return { created: false, cancelled: true };
    }

    const viaExplorer = await createThroughExplorer(posixRel, root, opts, bus);
    if (viaExplorer === "stopped") return { created: false, cancelled: true };
    if (viaExplorer === true) {
      bus({ type: "file.create.done", path: posixRel, via: "explorer" });
      return { created: true, via: "explorer" };
    }

    // Bring the Explorer forward so the new file is visible where a person would look.
    try {
      await vscode.commands.executeCommand("workbench.view.explorer");
      await sleep(180 + Math.round(Math.random() * 160));
    } catch (_) { /* view command unavailable: still create the file below */ }
    // The cursor goes to the file tree, where the new file is about to appear.
    await mouseToExplorer(bus, `new file ${baseName}`);

    // writeFile creates any missing parent folders, then the empty file.
    await vscode.workspace.fs.writeFile(uri, Buffer.from("", "utf8"));
    bus({ type: "file.create.naming", path: posixRel, name: baseName });

    try {
      await vscode.commands.executeCommand("revealInExplorer", uri);
      await sleep(260 + Math.round(Math.random() * 220));
    } catch (_) { /* reveal is cosmetic; the file already exists */ }

    bus({ type: "file.create.done", path: posixRel });
    return { created: true };
  } catch (err) {
    // Last resort: make sure the parent exists and the file is on disk so the job can continue.
    try {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      await vscode.workspace.fs.writeFile(uri, Buffer.from("", "utf8"));
    } catch (_) { /* surfaced below */ }
    bus({ type: "file.create.fallback", path: posixRel, note: String(err && err.message ? err.message : err) });
    return { created: true, fallback: true };
  }
}

function explorerPoint() {
  if (!cachedRect) return null;
  return {
    x: cachedRect.left + cfg().get("mouse.explorerOffsetX", 120),
    y: cachedRect.top + cfg().get("mouse.explorerOffsetY", 220),
  };
}

/**
 * Move the cursor over the Explorer tree. It only hovers: a click at a fixed
 * offset could open whatever file happens to be under it.
 */
async function mouseToExplorer(bus, reason) {
  if (!humanInput || !humanInput.enabled) return;
  await decisionPause(bus, reason || "look at the explorer");
  await refreshRect();
  const point = explorerPoint();
  if (!point) return;
  await humanInput.moveTo(
    point.x + Math.round((Math.random() - 0.5) * 40),
    point.y + Math.round((Math.random() - 0.5) * 120),
    { speed: mouseSpeed() }
  );
  bus({ type: "mouse.move", area: "explorer", reason: reason || "" });
}

/** After a failed command: go to the terminal, scroll back through the output, return to the prompt. */
async function readTerminalOutput(bus, kind) {
  if (!humanInput || !humanInput.enabled) return;
  await mouseToTerminal(bus, `read the ${kind} output`);
  const ticks = 2 + Math.floor(Math.random() * 4);
  await humanInput.scroll(-ticks);
  bus({ type: "mouse.scroll", area: "terminal", clicks: -ticks, reason: `read the ${kind} output` });
  await sleep(700 + Math.round(Math.random() * 1400));
  await humanInput.scroll(ticks);
  bus({ type: "mouse.scroll", area: "terminal", clicks: ticks, reason: "back to the prompt" });
}

/**
 * While something slow runs (a build, an install, the model thinking), the
 * cursor does not sit frozen: every few seconds it shifts a little around
 * `pointFn()`. Returns a function that stops the drift and waits for any move
 * in flight, so the next deliberate action never overlaps with it.
 */
function startIdleDrift(bus, pointFn, area) {
  if (!humanInput || !humanInput.enabled) return async () => {};
  let stopped = false;
  let timer = null;
  let inFlight = Promise.resolve();
  const schedule = () => {
    timer = setTimeout(() => {
      if (stopped) return;
      inFlight = (async () => {
        try {
          const point = pointFn();
          if (!point) return;
          await humanInput.moveTo(
            point.x + Math.round((Math.random() - 0.5) * 140),
            point.y + Math.round((Math.random() - 0.5) * 70),
            { speed: mouseSpeed() * 0.8 }
          );
          bus({ type: "mouse.idle", area });
        } catch (_) { /* cosmetic only */ }
      })().then(() => {
        if (!stopped) schedule();
      });
    }, 3500 + Math.round(Math.random() * 6000));
  };
  schedule();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await inFlight;
  };
}

async function refreshRect() {
  if (!humanInput || !humanInput.enabled) return null;
  // Always re-measure: the window may have been moved or resized since last time.
  try {
    cachedRect = await humanInput.windowRect({ fresh: true });
  } catch (_) {
    cachedRect = null; // no usable rectangle: mouse helpers skip rather than click blind
  }
  return cachedRect;
}

async function mouseToEditor(bus, reason, filePath) {
  if (!humanInput || !humanInput.enabled) return;
  await decisionPause(bus, reason || "move to editor");
  await refreshRect();
  const point = editorPoint();
  if (!point) return;
  const x = point.x + Math.round((Math.random() - 0.5) * 60);
  const y = point.y + Math.round((Math.random() - 0.5) * 40);
  await humanInput.moveTo(x, y, { speed: mouseSpeed() });
  bus({ type: "mouse.move", area: "editor", reason: reason || "", path: filePath || "" });
}

async function mouseClick(bus, area) {
  if (!humanInput || !humanInput.enabled) return;
  await humanInput.click();
  bus({ type: "mouse.click", area });
}

async function mouseToTerminal(bus, reason) {
  if (!humanInput || !humanInput.enabled) return;
  await decisionPause(bus, reason || "move to terminal");
  await refreshRect();
  const point = terminalPoint();
  if (!point) return;
  await humanInput.moveTo(
    point.x + Math.round((Math.random() - 0.5) * 90),
    point.y + Math.round((Math.random() - 0.5) * 30),
    { speed: mouseSpeed() }
  );
  bus({ type: "mouse.move", area: "terminal", reason: reason || "" });
}

async function scrollToLine(editor, line, bus, filePath) {
  if (!humanInput || !humanInput.enabled || !editor.visibleRanges || !editor.visibleRanges.length) return;
  const visible = editor.visibleRanges[0];
  if (line >= visible.start.line && line <= visible.end.line) return;
  const delta = line - visible.start.line;
  const clicks = Math.sign(delta) * Math.max(1, Math.min(14, Math.round(Math.abs(delta) / 3)));
  await mouseToEditor(bus, "scroll to target line", filePath);
  await humanInput.scroll(clicks);
  bus({ type: "mouse.scroll", path: filePath, clicks, delta });
}

async function nudgeMouse(bus, filePath) {
  if (!humanInput || !humanInput.enabled) return;
  const point = editorPoint();
  if (!point) return;
  await humanInput.moveTo(
    point.x + Math.round((Math.random() - 0.5) * 90),
    point.y + Math.round((Math.random() - 0.5) * 55),
    { speed: mouseSpeed() * 1.4 } // a small idle drift, a little brisker than a deliberate move
  );
  bus({ type: "mouse.move", area: "editor", reason: "micro-nudge", path: filePath });
}

// The short hesitation before a person decides to move the mouse.
async function decisionPause(bus, reason) {
  if (!humanInput || !humanInput.enabled) return;
  const min = cfg().get("mouse.decisionMinMs", 560);
  const max = cfg().get("mouse.decisionMaxMs", 1800);
  let waitMs = min + Math.random() * Math.max(0, max - min);
  if (Math.random() < 0.12) waitMs += 400 + Math.random() * 800; // thinking
  waitMs = Math.round(waitMs);
  await sleep(waitMs);
  bus({ type: "mouse.decision", reason, waitMs });
}

/* ------------------------------------------------------------------ */
/* event bus                                                          */
/* ------------------------------------------------------------------ */

function publish(jobId, event) {
  const record = jobs.get(jobId);
  const payload = Object.assign({ at: new Date().toISOString() }, event);
  if (record) {
    record.events.push(payload);
    record.status = event.type === "job.done" ? event.status : record.status;
  }
  const line = `data: ${JSON.stringify(payload)}\n\n`;
  const set = subscribers.get(jobId);
  if (set) for (const res of set) res.write(line);
}

let lastOwnNoticeAt = 0;

/** Show one of this extension's own notices and remember when, so the toast sweep leaves it alone. */
function ownNotice(message) {
  lastOwnNoticeAt = Date.now();
  return vscode.window.showInformationMessage(message);
}

/**
 * Close pop-up notifications that would sit over the work (update prompts,
 * "install recommended extension", and the like), at points between actions.
 *
 * What this cannot do: the extension API gives no way to read another
 * extension's notification or even to know one is showing, so a notification
 * cannot be judged relevant or answered from here. The toasts are hidden, not
 * discarded — each one stays listed under the bell icon for the PC's owner.
 * This extension's own "automated agent" notice is never swept: nothing is
 * hidden for 30 seconds after one is shown, and the status-bar marker is
 * not a notification at all.
 */
async function dismissStrayToasts() {
  if (cfg().get("dismissNotifications", true) === false) return;
  if (Date.now() - lastOwnNoticeAt < 30_000) return;
  try {
    await vscode.commands.executeCommand("notifications.hideToasts");
  } catch (_) { /* command unavailable: nothing to do */ }
}

/** First-person senior narration streamed to the local sender. */
function speak(bus, text) {
  if (!text) return;
  bus({ type: "narrate", text: String(text) });
}

/* ------------------------------------------------------------------ */
/* HTTP server                                                        */
/* ------------------------------------------------------------------ */

function configuredToken() {
  return String(cfg().get("token", "") || "");
}

function tokenIsUsable() {
  return !PLACEHOLDER_TOKENS.has(configuredToken().trim());
}

function authorized(req) {
  if (!tokenIsUsable()) return false; // an unset or placeholder token authenticates nobody
  const digest = (value) => crypto.createHash("sha256").update(String(value)).digest();
  // Compare fixed-length digests in constant time so the token cannot be probed by timing.
  return crypto.timingSafeEqual(
    digest(req.headers.authorization || ""),
    digest(`Bearer ${configuredToken()}`)
  );
}

/** Look up a job that can still be controlled; answers 404/409 itself otherwise. */
function controllableJob(res, jobId) {
  const record = jobs.get(jobId);
  if (!record) {
    json(res, 404, { error: "unknown job" });
    return null;
  }
  if (isFinished(record)) {
    json(res, 409, { error: "job already finished", status: record.status });
    return null;
  }
  return record;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function json(res, code, value) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}

async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  const authed = authorized(req);

  if (url.pathname === "/health" && req.method === "GET") {
    // Liveness is public; the repo path and model are only shown to the token holder.
    if (!authed) return json(res, 200, { ok: true, tokenConfigured: tokenIsUsable() });
    // The LLM host is reported too: a key from one provider sent to another's URL is the usual 401.
    let llmHost = "";
    try {
      llmHost = new URL(cfg().get("baseUrl", DEFAULT_BASE_URL)).host;
    } catch (_) { /* malformed baseUrl: leave empty */ }
    return json(res, 200, { ok: true, root: repoRoot(), model: cfg().get("model"), llmHost, busy: !!activeJobId });
  }

  if (!authed) {
    return json(res, 401, {
      error: tokenIsUsable()
        ? "invalid bearer token"
        : "remoteTypist.token is not set on the friend PC (the CHANGE-ME placeholder is rejected)",
    });
  }

  if (url.pathname === "/api/job" && req.method === "POST") {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (err) {
      return json(res, 400, { error: `invalid JSON: ${err.message}` });
    }
    if (!body.problem || typeof body.problem !== "string") {
      return json(res, 400, { error: "problem is required" });
    }
    const active = activeJobId ? jobs.get(activeJobId) : null;
    if (active && !isFinished(active)) {
      return json(res, 409, { error: "another job is already running on this machine", jobId: activeJobId });
    }
    const jobId = `job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    jobs.set(jobId, { status: "queued", events: [], problem: body.problem, opts: null, liveOptions: {} });
    activeJobId = jobId;
    json(res, 202, { jobId, status: "queued" });
    runJob(jobId, body).catch((err) => publish(jobId, { type: "error", message: String(err) }));
    return;
  }

  const problemMatch = url.pathname.match(/^\/api\/job\/([^/]+)\/problem$/);
  if (problemMatch && req.method === "POST") {
    const jobId = problemMatch[1];
    const record = controllableJob(res, jobId);
    if (!record) return;
    let patch;
    try {
      patch = JSON.parse(await readBody(req));
    } catch (err) {
      return json(res, 400, { error: `invalid JSON: ${err.message}` });
    }
    if (!patch.problem || typeof patch.problem !== "string" || !patch.problem.trim()) {
      return json(res, 400, { error: "problem is required" });
    }
    record.problem = patch.problem.trim();
    publish(jobId, {
      type: "problem.updated",
      preview: record.problem.slice(0, 180),
      chars: record.problem.length,
    });
    return json(res, 200, { jobId, status: "problem-updated", chars: record.problem.length });
  }

  // Live steer: update problem/requirements and immediately interrupt friend-PC work to re-plan.
  const steerMatch = url.pathname.match(/^\/api\/job\/([^/]+)\/steer$/);
  if (steerMatch && req.method === "POST") {
    const jobId = steerMatch[1];
    const record = controllableJob(res, jobId);
    if (!record) return;
    let patch;
    try {
      patch = JSON.parse(await readBody(req));
    } catch (err) {
      return json(res, 400, { error: `invalid JSON: ${err.message}` });
    }
    const problem = typeof patch.problem === "string" ? patch.problem.trim() : "";
    const prompt = typeof patch.prompt === "string" ? patch.prompt.trim() : "";
    if (!problem && !prompt) {
      return json(res, 400, { error: "problem or prompt is required" });
    }
    if (problem) {
      record.problem = problem;
      publish(jobId, {
        type: "problem.updated",
        preview: record.problem.slice(0, 180),
        chars: record.problem.length,
      });
    }
    record.pendingSteer = {
      prompt: prompt || "",
      problem: record.problem || problem,
      at: new Date().toISOString(),
    };
    interrupted.add(jobId);
    paused.delete(jobId); // wake if paused so steering applies now
    publish(jobId, {
      type: "prompt.steering",
      prompt: prompt || "",
      preview: (prompt || record.problem || "").slice(0, 180),
      immediate: true,
    });
    return json(res, 202, { jobId, status: "steering", interrupted: true });
  }

  const eventMatch = url.pathname.match(/^\/api\/job\/([^/]+)\/events$/);
  if (eventMatch && req.method === "GET") {
    const jobId = eventMatch[1];
    const record = jobs.get(jobId);
    if (!record) return json(res, 404, { error: "unknown job" });

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    // Replay history; a finished job's own job.done event is already in it.
    // ?since=N skips the first N events, for a reader that already has them.
    const since = Math.max(0, Math.floor(Number(url.searchParams.get("since")) || 0));
    for (const event of record.events.slice(since)) res.write(`data: ${JSON.stringify(event)}\n\n`);

    const set = subscribers.get(jobId) || new Set();
    set.add(res);
    subscribers.set(jobId, set);
    req.on("close", () => set.delete(res));
    return;
  }

  const pauseMatch = url.pathname.match(/^\/api\/job\/([^/]+)\/pause$/);
  if (pauseMatch && req.method === "POST") {
    const jobId = pauseMatch[1];
    if (!controllableJob(res, jobId)) return;
    paused.add(jobId);
    publish(jobId, { type: "job.paused" });
    return json(res, 202, { jobId, status: "paused" });
  }

  const resumeMatch = url.pathname.match(/^\/api\/job\/([^/]+)\/resume$/);
  if (resumeMatch && req.method === "POST") {
    const jobId = resumeMatch[1];
    if (!controllableJob(res, jobId)) return;
    paused.delete(jobId);
    publish(jobId, { type: "job.resumed" });
    return json(res, 202, { jobId, status: "running" });
  }

  const cancelMatch = url.pathname.match(/^\/api\/job\/([^/]+)\/cancel$/);
  if (cancelMatch && req.method === "POST") {
    const jobId = cancelMatch[1];
    if (!controllableJob(res, jobId)) return;
    cancelled.add(jobId);
    paused.delete(jobId); // wake waitIfPaused so cancel can finish
    publish(jobId, { type: "job.cancel.requested" });
    return json(res, 202, { jobId, status: "cancelling" });
  }

  // A question about the project. Allowed while the job runs and after it has finished.
  const askMatch = url.pathname.match(/^\/api\/job\/([^/]+)\/ask$/);
  if (askMatch && req.method === "POST") {
    const jobId = askMatch[1];
    const record = jobs.get(jobId);
    if (!record) return json(res, 404, { error: "unknown job" });
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch (err) {
      return json(res, 400, { error: `invalid JSON: ${err.message}` });
    }
    const question = typeof body.question === "string" ? body.question.trim().slice(0, 4000) : "";
    if (!question) return json(res, 400, { error: "question is required" });
    // `events` tells the caller where to resume the event stream from to see only the answer.
    json(res, 202, { jobId, status: "answering", events: record.events.length });
    answerQuestion(jobId, question).catch(() => {});
    return;
  }

  // Live speed control: change typing speed from the operator's machine mid-job.
  const optionsMatch = url.pathname.match(/^\/api\/job\/([^/]+)\/options$/);
  if (optionsMatch && req.method === "POST") {
    const jobId = optionsMatch[1];
    const record = controllableJob(res, jobId);
    if (!record) return;
    let patch;
    try {
      patch = JSON.parse(await readBody(req));
    } catch (err) {
      return json(res, 400, { error: `invalid JSON: ${err.message}` });
    }
    const applied = applyLiveOptions(record, patch);
    if (!Object.keys(applied).length) {
      return json(res, 400, { error: "typingDelayMs (1-2000) or chunkChars (1-500) is required" });
    }
    const current = Object.assign({}, record.liveOptions, record.opts
      ? { typingDelayMs: record.opts.typingDelayMs, chunkChars: record.opts.chunkChars }
      : {});
    publish(jobId, Object.assign({ type: "options.updated" }, current));
    return json(res, 200, { jobId, status: "options-updated", options: current });
  }

  const statusMatch = url.pathname.match(/^\/api\/job\/([^/]+)$/);
  if (statusMatch && req.method === "GET") {
    const id = statusMatch[1];
    const record = jobs.get(id);
    if (!record) return json(res, 404, { error: "unknown job" });
    const isPaused = paused.has(id) && !isFinished(record);
    return json(res, 200, {
      status: isPaused ? "paused" : record.status,
      events: record.events.length,
      paused: isPaused,
      options: record.opts
        ? { typingDelayMs: record.opts.typingDelayMs, chunkChars: record.opts.chunkChars }
        : record.liveOptions || {},
    });
  }

  json(res, 404, { error: "not found" });
}

function startServer() {
  if (server) return;
  const host = cfg().get("host", "127.0.0.1");
  const port = cfg().get("port", 8787);
  server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      if (!res.headersSent) json(res, 500, { error: String(err) });
    });
  });
  server.on("error", (err) => {
    vscode.window.showErrorMessage(`Remote Typist listener failed: ${err.message}`);
    server = undefined;
  });
  server.listen(port, host, () => {
    // Icon only in the bar; the automation disclosure lives in the hover tooltip.
    if (statusBar) {
      statusBar.text = "$(robot)";
      statusBar.tooltip = `Black Rabbit — automated agent, no human typing. Listening on ${host}:${port}.`;
    }
    ownNotice(`Black Rabbit automated demo listening on ${host}:${port}. No human is typing on this screen.`);
  });
}

function stopServer() {
  if (!server) return;
  server.close();
  server = undefined;
  if (statusBar) {
    statusBar.text = "$(robot)";
    statusBar.tooltip = "Black Rabbit — automated agent, no human typing. Listener stopped.";
  }
}

/* ------------------------------------------------------------------ */
/* LLM planning (runs on the friend's computer)                       */
/* ------------------------------------------------------------------ */

/*
 * The planning prompt is assembled from three parts so that the scripted
 * "first attempt fails" section is only sent when that option is actually on
 * (options.requireFailThenPass). The reply's "commentary" field is a short
 * note written for the person following the session — it is narration, not
 * the model's private reasoning, and is named accordingly.
 */
const PROMPT_ROLE = `You are a senior software engineer sitting in front of VS Code on the user's machine.

The "problem" field is a real product/task brief from a teammate. Treat it as requirements only.

"commentary" is a short note for the person following along. It explains the design, not just the actions: the approach I am taking, why I chose it over the obvious alternative, and what I am wary of (an edge case, a contract, a trade-off). It must read like a senior engineer talking through the work at the keyboard: complete first-person sentences, concrete file/symbol names, honest doubt.
Example tone: "I'm putting the normalisation in one pure function so the tests can hit it directly. A single regex replace is enough here; splitting on separators would need a second pass for leading and trailing hyphens. Non-strings return an empty string instead of throwing, because callers pass form values straight through."
No telegraphic chips. No hype. Prefer 3-5 full sentences.

Write code the way a senior would ship it:
  - ALWAYS explore before editing: use repoTree + currentFiles; say what you inspected in commentary.
  - Prefer small surgical patches (about 5-20 lines). Do not dump whole files when real code already exists.
  - Structure: clear names, early returns / guard clauses, handle empty and bad input explicitly, avoid clever one-liners that hide bugs.
  - Work in the language the brief or the repo calls for, and match its module style, naming conventions and existing formatting.
  - Tests should cover happy path AND at least one awkward case (empty, punctuation, type edge) — not a single toy assert.
  - Comment for the reviewer. Give each public function, class and module a short doc comment in the language's own style (JSDoc, Javadoc/KDoc, XML doc comments, docstrings, Go doc comments): what it does and any contract the signature does not show. Inside a body, add a brief comment only where the reason is not obvious — say why, not what. One or two lines each; never restate the code; no commented-out code.
  - Create missing source/tests/build manifests when the brief requires them, using the language's standard layout so the host can detect how to build and test: package.json scripts (JavaScript/TypeScript), pom.xml or build.gradle(.kts) with JUnit (Java/Kotlin), a .csproj plus an xUnit test project (C#/.NET), CMakeLists.txt with enable_testing() and add_test() (C/C++), go.mod with _test.go files (Go), Cargo.toml (Rust), pyproject.toml or requirements.txt with pytest (Python), and the equivalent standard manifest for any other language.
  - The "verification" field lists the toolchains the host detected and the exact build/test commands it will run. If they are empty, the manifest you write decides them.
  - If toolchain/deps are missing, say so and rely on setup — do not pretend.
  - After edits, verify. On failure: read the error, undo or narrow the fix, don't pile patches.
  - Keep steps few (1-3).`;

// Sent only when options.requireFailThenPass is on: the scripted demo arc.
const PROMPT_SCRIPTED_FAILURE = `Never treat host session rules (typo once, fail once, then green) as part of the user's problem text.
Do not paste those host rules into "commentary" or into code comments.

Host-enforced session shape (do NOT put this in the user's problem text; follow silently):
  1. First implementation pass MUST leave one real behavioral bug so build/test fails once (wrong edge case, bad export, off-by-one, missing guard). A typing typo may also be injected by the host.
  2. Set "done": false on that first pass.
  3. Second pass: fix the bug properly, strengthen the test if needed, set "done": true, expect green.
When previousRound already shows a failure, fix it for real and set "done": true. Never claim success on the first verify.`;

const PROMPT_FORMAT = `Return ONLY one JSON object. No markdown fences. No text before or after the JSON.
JSON must be strict: double quotes only (never single quotes), and put newlines inside "text" as \\n.
Shape:
{
  "commentary": "Two to four complete first-person sentences about what I am doing and why.",
  "steps": [
    {
      "file": "repo-relative/path.ext",
      "startLine": 10,
      "endLine": 12,
      "text": "replacement text (empty string means delete the range)",
      "reason": "one or two first-person sentences: the design decision behind this edit and why",
      "undoBefore": 0
    }
  ],
  "highlights": [],
  "done": false,
  "finalMessage": ""
}

Rules:
  - startLine and endLine are 1-based and INCLUSIVE.
  - "undoBefore": n means press Ctrl+Z n times before this step (use when correcting your own previous edit).
  - Never rewrite a whole file in one step unless the file is tiny.
  - "highlights" is normally an empty list. Only when previousRound says the operator changed the requirement, list up to two places in EXISTING files that the change is about, as { "file": "...", "startLine": 1, "endLine": 3, "note": "one sentence said while pointing at it" }. They are shown to the person following before you edit.
  - If build/test output is provided, fix exactly what failed.
  - Set "done": true only when you expect build and tests to pass and the problem is solved.`;

/** The planning system prompt; the scripted-failure section is included only when asked for. */
function buildSystemPrompt(scriptedFailure = true) {
  return [PROMPT_ROLE, scriptedFailure ? PROMPT_SCRIPTED_FAILURE : "", PROMPT_FORMAT].filter(Boolean).join("\n\n");
}

function stripCodeFences(text) {
  let s = String(text || "").trim();
  const fenced = s.match(/```(?:json|JSON)?\s*([\s\S]*?)```/);
  if (fenced) s = fenced[1].trim();
  return s;
}

function extractBalancedObjects(text) {
  const out = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escape = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        out.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return out;
}

function repairLooseJson(raw) {
  let s = String(raw || "");
  // Common model mistake: 'string' instead of "string" for values.
  s = s.replace(/:\s*'((?:\\'|[^'])*)'/g, (_, inner) => `: ${JSON.stringify(inner.replace(/\\'/g, "'"))}`);
  // Trailing commas before } or ]
  s = s.replace(/,\s*([}\]])/g, "$1");
  return s;
}

function parseJsonCandidate(raw) {
  const attempts = [String(raw || ""), repairLooseJson(raw)];
  let lastErr = null;
  for (const attempt of attempts) {
    try {
      return JSON.parse(attempt);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("JSON parse failed");
}

function extractJson(text) {
  const trimmed = stripCodeFences(text);
  try {
    return parseJsonCandidate(trimmed);
  } catch (_) { /* try balanced objects below */ }

  const candidates = extractBalancedObjects(trimmed);
  let lastErr = null;
  for (const raw of candidates) {
    try {
      const parsed = parseJsonCandidate(raw);
      if (parsed && typeof parsed === "object" && Array.isArray(parsed.steps)) return parsed;
    } catch (err) {
      lastErr = err;
    }
  }
  for (const raw of candidates.slice().reverse()) {
    try {
      return parseJsonCandidate(raw);
    } catch (err) {
      lastErr = err;
    }
  }
  const preview = trimmed.slice(0, 240).replace(/\s+/g, " ");
  throw new Error(`LLM did not return JSON${lastErr ? ` (${lastErr.message})` : ""}: ${preview}`);
}

function messageText(message) {
  if (!message || typeof message !== "object") return "";
  // Some gateways return content as a list of parts instead of one string.
  const content = Array.isArray(message.content)
    ? message.content.map((part) => (part && typeof part.text === "string" ? part.text : "")).join("")
    : message.content;
  const parts = [content, message.reasoning_content, message.reasoning];
  return parts
    .map((p) => (typeof p === "string" ? p : ""))
    .filter(Boolean)
    .join("\n")
    .trim();
}

/**
 * One POST to {baseUrl}/chat/completions.
 * Returns { text, finishReason, refusal, usage, maxTokens } — the finish reason
 * and token usage are kept because they are the only way to tell *why* a reply
 * came back empty.
 */
async function chatOnce(baseUrl, apiKey, body) {
  const call = (payload) => fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
    // A hung provider must not hold the single job slot forever.
    signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
  });

  let response = await call(body);
  if (response.status === 400 && body.response_format) {
    const withoutJsonMode = Object.assign({}, body);
    delete withoutJsonMode.response_format;
    response = await call(withoutJsonMode);
  }
  if (!response.ok) {
    throw new Error(`LLM request failed: ${response.status} ${await response.text()}`);
  }
  const result = await response.json();
  const choice = (result.choices && result.choices[0]) || {};
  return {
    text: messageText(choice.message),
    finishReason: String(choice.finish_reason || ""),
    refusal: choice.message && choice.message.refusal ? String(choice.message.refusal) : "",
    usage: result.usage || {},
    maxTokens: body.max_tokens,
  };
}

/** Why a reply had no text, in words the operator can act on. */
function describeEmptyReply(reply, model) {
  const used = reply.usage && reply.usage.completion_tokens;
  const detail = [
    `finish_reason=${reply.finishReason || "none"}`,
    used != null ? `completion_tokens=${used}` : "",
    `max_tokens=${reply.maxTokens}`,
    `model=${model}`,
  ].filter(Boolean).join(", ");
  if (reply.finishReason === "length") {
    return `The model used its whole reply allowance on reasoning and wrote no answer (${detail}). Use a lighter model or a smaller task.`;
  }
  if (reply.refusal || /refus|content_filter|safety/i.test(reply.finishReason)) {
    return `The model declined this request and returned no text (${detail})${reply.refusal ? `: ${reply.refusal.slice(0, 300)}` : ""}.`;
  }
  return `The model returned an empty reply (${detail}).`;
}

/**
 * Ask for a completion and insist on some text back. Models that reason before
 * answering count that reasoning against max_tokens; if it used the whole
 * allowance, ask once more with twice the room. Any other empty reply is an
 * error that says what the provider reported.
 */
async function chatText(baseUrl, apiKey, payload, messages) {
  const body = Object.assign({}, payload, { messages });
  let reply = await chatOnce(baseUrl, apiKey, body);
  if (!reply.text && reply.finishReason === "length") {
    const roomier = Math.min(Number(payload.max_tokens) * 2, 32000);
    if (roomier > payload.max_tokens) {
      reply = await chatOnce(baseUrl, apiKey, Object.assign({}, body, { max_tokens: roomier }));
    }
  }
  if (!reply.text) throw new Error(describeEmptyReply(reply, payload.model));
  return reply;
}

function buildRepoTree(files) {
  const paths = (files || []).map((f) => f.path).filter(Boolean).sort();
  if (!paths.length) return "(empty workspace — you will create the first files)";
  return paths.map((p) => `- ${p}`).join("\n");
}

function summarizeFilesForModel(files) {
  return (files || []).map((f) => {
    const content = String(f.content || "");
    const lines = content === "" ? 0 : content.split("\n").length;
    return {
      path: f.path,
      lines,
      empty: !content.trim(),
      stub: /TODO|implement/i.test(content) && lines <= 8,
      content: content.length > 24_000 ? `${content.slice(0, 24_000)}\n/* … truncated for planning … */` : content,
    };
  });
}

function clampPlanSteps(plan, files) {
  const byPath = new Map((files || []).map((f) => [f.path, f]));
  const steps = Array.isArray(plan.steps) ? plan.steps : [];
  plan.steps = steps.filter((step) => {
    if (!step || !step.file) return false;
    const existing = byPath.get(step.file);
    if (!existing) return true;
    const lineCount = String(existing.content || "").split("\n").length;
    const start = Number(step.startLine || 1);
    const end = Number(step.endLine == null ? start : step.endLine);
    const spansWhole = start <= 1 && end >= Math.max(1, lineCount);
    const nontrivial = String(existing.content || "").trim().length > 80 && lineCount > 8
      && !/TODO|implement/i.test(existing.content);
    if (spansWhole && nontrivial) {
      // Drop blind whole-file rewrites of real code; force a tighter plan next round via feedback.
      return false;
    }
    return true;
  });
  return plan;
}

/**
 * Build the /chat/completions request body for the configured provider.
 * The endpoint is OpenAI-compatible everywhere, but providers differ in which
 * optional fields they accept:
 *
 *   - Anthropic (api.anthropic.com/v1): current Claude models reject a custom
 *     `temperature`, and `response_format: json_object` is refused outright,
 *     so neither is sent. The plan still comes back as JSON because the system
 *     prompt demands it and extractJson() parses it. Thinking is on by default
 *     and counts toward max_tokens, hence the larger limit.
 *   - NVIDIA NIM: json_object mode is unreliable; thinking is switched off.
 *   - Everyone else: temperature plus json_object mode (dropped on a 400).
 */
function buildChatPayload(baseUrl, model, messages) {
  const isNvidia = /integrate\.api\.nvidia\.com/i.test(baseUrl) || /^nvidia\//i.test(String(model));
  const isAnthropicHost = /\/\/api\.anthropic\.com(?:[/:]|$)/i.test(baseUrl);
  // Claude served through another gateway, e.g. "anthropic/claude-sonnet-5-5".
  const isClaudeModel = /(?:^|\/)claude-/i.test(String(model));

  const payload = { model, max_tokens: isAnthropicHost || isClaudeModel ? 16000 : 8192, messages };
  if (!isAnthropicHost && !isClaudeModel) payload.temperature = 0.2;

  if (isNvidia) {
    // Keep Nemotron focused on the JSON plan instead of long reasoning traces.
    payload.chat_template_kwargs = { enable_thinking: false };
  } else if (!isAnthropicHost) {
    payload.response_format = { type: "json_object" };
  }
  return payload;
}

async function askLLM({ problem, files, feedback, round, maxRounds, apiKey, baseUrl: baseUrlOverride, model: modelOverride, repoTree, verification, scriptedFailure }) {
  const baseUrl = (baseUrlOverride || cfg().get("baseUrl", DEFAULT_BASE_URL)).replace(/\/$/, "");
  const model = modelOverride || cfg().get("model", "nvidia/nemotron-3.5-lightning-30b-a3b");
  const systemPrompt = buildSystemPrompt(scriptedFailure !== false);
  const userPayload = JSON.stringify({
    problem,
    repoTree: repoTree || buildRepoTree(files),
    verification: verification || null,
    currentFiles: summarizeFilesForModel(files),
    previousRound: feedback || null,
    round,
    maxRounds,
    planningRules: [
      "Inspect repoTree and currentFiles before deciding edits.",
      "Prefer surgical patches over whole-file rewrites.",
      "Mention the files you surveyed in commentary.",
    ],
  });
  const payload = buildChatPayload(baseUrl, model, [
    { role: "system", content: systemPrompt },
    { role: "user", content: userPayload },
  ]);

  const once = async (messages) => (await chatText(baseUrl, apiKey, payload, messages)).text;

  let content = await once(payload.messages);
  let plan;
  try {
    plan = extractJson(content);
  } catch (err) {
    content = await once([
      { role: "system", content: systemPrompt },
      { role: "user", content: userPayload },
      { role: "assistant", content: String(content || "").slice(0, 6000) },
      {
        role: "user",
        content: `Your previous reply was not valid strict JSON (${err.message}). Reply again with ONLY one JSON object. Double quotes only. Escape newlines in "text" as \\n. Include a "steps" array.`,
      },
    ]);
    plan = extractJson(content);
  }
  if (!Array.isArray(plan.steps)) throw new Error("LLM plan has no steps array");
  return clampPlanSteps(plan, files);
}

/* ------------------------------------------------------------------ */
/* typing engine — this is the "human hands"                          */
/* ------------------------------------------------------------------ */

/**
 * After Enter, bring what the editor did on its own in line with what is about
 * to be typed, so the two do not pile up:
 *
 *   - The editor auto-indents the new line (and continues a doc comment with
 *     " * "). If that is exactly how the next line starts, those characters
 *     are not typed again; if it is something else, it is removed first.
 *   - Typing "{" makes the editor add "}" itself, and Enter between the two
 *     pushes that "}" onto the line below. When the text reaches its own
 *     closing line, the caret simply steps onto the one already there.
 *
 * Returns the index in `textStr` to continue typing from. Purely cosmetic: the
 * caller reconciles the buffer with the intended text afterwards either way.
 */
async function settleAfterNewline(editor, textStr, index, state) {
  try {
    const doc = editor.document;
    const pos = editor.selection.active;
    const lineText = doc.lineAt(pos.line).text;
    const newline = textStr.indexOf("\n", index);
    const upcoming = textStr.slice(index, newline < 0 ? textStr.length : newline);

    const isCloserLine = /^\s*(?:[)}\]]+[;,]?|\*\/)\s*$/.test(upcoming);
    if (state.pendingClosers > 0 && isCloserLine && !lineText.trim() && pos.line + 1 < doc.lineCount
      && doc.lineAt(pos.line + 1).text.trim() === upcoming.trim()) {
      const range = new vscode.Range(new vscode.Position(pos.line, 0), doc.lineAt(pos.line + 1).range.end);
      await editor.edit((builder) => builder.replace(range, upcoming));
      const end = new vscode.Position(pos.line, upcoming.length);
      editor.selection = new vscode.Selection(end, end);
      state.pendingClosers--;
      return index + upcoming.length;
    }

    const have = lineText.slice(0, pos.character);
    if (have) {
      if (upcoming.startsWith(have)) return index + have.length; // already there: do not type it twice
      if (/^[\s*/#-]*$/.test(have)) {
        await editor.edit((builder) => builder.delete(new vscode.Range(new vscode.Position(pos.line, 0), pos)));
        const home = new vscode.Position(pos.line, 0);
        editor.selection = new vscode.Selection(home, home);
      }
    }
  } catch (_) { /* cosmetic only */ }
  return index;
}

async function typeText(editor, text, opts, bus, rel) {
  const textStr = String(text == null ? "" : text);
  const rhythm = new TypingRhythm(opts.typingDelayMs, opts.humanize);
  const live = editor && editor.document && editor.selection ? editor : null; // absent in some tests
  const state = { pendingClosers: 0 };
  const unnoticed = []; // slips left in the text for now: { index in textStr, wrong }
  let emitted = 0;
  // One deliberate typo per job (senior catch-and-fix), then continue with intended text.
  const typoAt = !opts._typoDone && opts.forceTypoOnce !== false && textStr.length >= 8
    ? Math.min(Math.max(3, Math.floor(textStr.length * 0.35)), textStr.length - 2)
    : -1;

  for (let i = 0; i < textStr.length; ) {
    if (opts.jobId) {
      await waitIfPaused(opts.jobId);
      if (shouldStopWork(opts.jobId)) return;
    }
    if (i === typoAt && !opts._typoDone) {
      const correct = textStr[i];
      const wrong = correct === "d" ? "s" : correct === "e" ? "w" : /[a-z]/i.test(correct) ? "x" : correct;
      opts._typoDone = true;
      bus({ type: "typing.typo", path: rel, wrong, correct });
      await vscode.commands.executeCommand("type", { text: wrong });
      await sleep(rhythm.delayFor(wrong) + 180);
      await vscode.commands.executeCommand("deleteLeft");
      await sleep(rhythm.delayFor("\b"));
      bus({ type: "typing.typo.fixed", path: rel, correct });
    }

    // Speed can be changed from the operator's machine mid-job; re-read it every keystroke.
    rhythm.setBase(opts.typingDelayMs);
    const chunkSize = Math.max(1, Math.floor(Number(opts.chunkChars)) || 1);

    // Now and then a finger lands on the neighbouring key. A letter or two may
    // follow before it is noticed; then it is backspaced and typed again.
    // Letters only, so auto-closing brackets and auto-indent are never involved.
    if (chunkSize === 1 && i !== typoAt && rhythm.shouldSlip(textStr[i], textStr[i - 1])) {
      // Not every slip is noticed on the spot. Some stay in the text and are caught
      // when the code is read back before it is run (reviewPendingTypos). Only inside
      // a job, which is what carries the list of files still to be read back.
      const wrongKey = adjacentKey(textStr[i]);
      if (opts._pendingReview && opts.deferTypos !== false && wrongKey !== textStr[i]
        && unnoticed.length < MAX_UNNOTICED_PER_PASS && Math.random() < UNNOTICED_SHARE) {
        await vscode.commands.executeCommand("type", { text: wrongKey });
        unnoticed.push({ index: i, wrong: wrongKey });
        i += 1;
        emitted += 1;
        await sleep(rhythm.delayFor(wrongKey, textStr[i]));
        continue;
      }
      let typed = 1;
      await vscode.commands.executeCommand("type", { text: wrongKey });
      await sleep(rhythm.delayFor(textStr[i], textStr[i + 1]));
      while (typed < 3 && /^[a-z]$/i.test(textStr[i + typed] || "") && Math.random() < 0.45) {
        await vscode.commands.executeCommand("type", { text: textStr[i + typed] });
        await sleep(rhythm.delayFor(textStr[i + typed], textStr[i + typed + 1]));
        typed++;
      }
      await sleep(rhythm.noticeDelay());
      for (let k = 0; k < typed; k++) {
        await vscode.commands.executeCommand("deleteLeft");
        await sleep(rhythm.delayFor("\b"));
      }
    }

    const chunk = textStr.slice(i, i + chunkSize);
    const lineCountBefore = live ? live.document.lineCount : 0;
    await vscode.commands.executeCommand("type", { text: chunk });
    i += chunk.length;
    if (live && chunk === "\n") {
      // Enter between an auto-closed pair opens two lines; the closer is now on the line below.
      if (live.document.lineCount - lineCountBefore >= 2) state.pendingClosers++;
      i = await settleAfterNewline(live, textStr, i, state);
    }
    // The wait depends on both the key just pressed and the one coming next.
    await sleep(rhythm.delayFor(chunk.slice(-1), textStr[i]));

    emitted += chunk.length;
    if (emitted >= 24 || chunk.includes("\n")) {
      bus({ type: "typing.progress", path: rel, chars: emitted });
      emitted = 0;
    }

    // The hand rarely leaves the keyboard mid-line; when it does, the typing waits for it.
    if (opts.humanize && Math.random() < 0.006) {
      await nudgeMouse(bus, rel);
    }
  }
  if (emitted) bus({ type: "typing.progress", path: rel, chars: emitted });
  return unnoticed;
}

const UNNOTICED_SHARE = 0.35; // of slips, how many are not caught on the spot
const MAX_UNNOTICED_PER_PASS = 2;

/** Line and column of a character index within `text`. */
function locateIndex(text, index) {
  const before = text.slice(0, index);
  const line = before.split("\n").length - 1;
  return { line, character: index - (before.lastIndexOf("\n") + 1) };
}

function replaceAt(line, character, replacement) {
  return line.slice(0, character) + replacement + line.slice(character + replacement.length);
}

/**
 * Where `actual` differs from `clean` by characters typed wrong in place.
 * Returns [{ line, character, wrong, right }] in reading order, or null when
 * the two are not the same length (then it is not just mistyped letters).
 */
function findMistypedCharacters(actual, clean) {
  if (actual.length !== clean.length) return null;
  const found = [];
  let line = 0;
  let character = 0;
  for (let i = 0; i < clean.length; i++) {
    if (actual[i] !== clean[i]) {
      const last = found[found.length - 1];
      if (last && last.end === i) {
        last.wrong += actual[i];
        last.right += clean[i];
        last.end = i + 1;
      } else {
        found.push({ line, character, wrong: actual[i], right: clean[i], end: i + 1 });
      }
    }
    if (clean[i] === "\n") {
      line += 1;
      character = 0;
    } else {
      character += 1;
    }
  }
  return found.map(({ end, ...fix }) => fix);
}

/**
 * Read the edited files back before anything is run, and fix the typos that
 * were left in while typing: go to each one, select the wrong letters, type
 * the right ones. Afterwards every file is exactly its intended text.
 *
 * options.only  — review just this file (used before editing it again)
 * options.quiet — no cursor work: just put the files right (cancel, steer)
 */
async function reviewPendingTypos(root, opts, bus, options = {}) {
  const pending = opts._pendingReview;
  if (!pending || !pending.size) return;
  const targets = options.only ? (pending.has(options.only) ? [options.only] : []) : [...pending.keys()];

  for (const rel of targets) {
    const clean = pending.get(rel);
    const abs = path.join(root, rel.split("/").join(path.sep));
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(abs));
      const editor = await vscode.window.showTextDocument(doc, { preview: false, preserveFocus: false });
      const fixes = options.quiet ? null : findMistypedCharacters(normalize(doc.getText()), clean);

      if (fixes && fixes.length) {
        bus({ type: "review.start", path: rel, count: fixes.length });
        await mouseToEditor(bus, "read the code back before running it", rel);
        await mouseClick(bus, "editor");
        await sleep(jitter(opts.typingDelayMs * 12));
        for (const fix of fixes) {
          if (opts.jobId) {
            await waitIfPaused(opts.jobId);
            if (shouldStopWork(opts.jobId)) break;
          }
          await scrollToLine(editor, fix.line, bus, rel);
          const from = new vscode.Position(fix.line, fix.character);
          const to = new vscode.Position(fix.line, fix.character + fix.wrong.length);
          editor.selection = new vscode.Selection(from, to);
          revealSelection(editor);
          await sleep(jitter(opts.typingDelayMs * 10)); // the moment of spotting it
          await vscode.commands.executeCommand("type", { text: fix.right });
          bus({ type: "review.fix", path: rel, line: fix.line + 1, wrong: fix.wrong, right: fix.right });
          await sleep(jitter(opts.typingDelayMs * 6));
        }
      }
      await reconcileDocument(editor, clean);
      await doc.save();
      if (fixes && fixes.length) bus({ type: "review.done", path: rel, count: fixes.length });
    } catch (_) {
      // Whatever went wrong with the editor, the file on disk must not keep a typo.
      try { fs.writeFileSync(abs, clean); } catch (_) { /* nothing more to do */ }
    }
    pending.delete(rel);
  }
}

async function applyStep(step, root, opts, bus) {
  if (opts.jobId) {
    await waitIfPaused(opts.jobId);
    if (shouldStopWork(opts.jobId)) return;
  }
  if (!step || !step.file) throw new Error("step.file is required");
  await dismissStrayToasts();
  const rel = safeRelative(step.file, root);
  // A file that still has typos waiting to be caught is read back before it is edited again.
  if (opts._pendingReview && opts._pendingReview.has(rel)) {
    await reviewPendingTypos(root, opts, bus, { only: rel });
  }
  const uri = vscode.Uri.file(path.join(root, rel.split("/").join(path.sep)));

  const created = await createFileVisibly(rel, root, opts, bus);
  if (created && created.cancelled) return;

  const doc = await vscode.workspace.openTextDocument(uri);
  const editor = await vscode.window.showTextDocument(doc, { preview: false, preserveFocus: false });
  bus({ type: "file.open", path: rel, reason: step.reason || "" });

  // The real cursor walks to the editor, clicks, and wheel-scrolls to the
  // region about to be edited, exactly as a person would.
  await mouseToEditor(bus, step.reason || "open file", rel);
  await mouseClick(bus, "editor");
  await scrollToLine(editor, Number(step.startLine || 1) - 1, bus, rel);

  if (step.undoBefore) {
    for (let i = 0; i < Number(step.undoBefore); i++) {
      await vscode.commands.executeCommand("editor.action.undo");
      await sleep(160);
      bus({ type: "typing.undo", path: rel, count: i + 1 });
    }
  }

  const before = normalize(editor.document.getText());
  const lines = before.split("\n");
  const start = Math.max(0, Math.min(Number(step.startLine || 1) - 1, lines.length));
  const endInput = Number(step.endLine == null ? step.startLine || 1 : step.endLine);
  const end = Math.max(start, Math.min(endInput, lines.length));
  const replacement = String(step.text == null ? "" : step.text);
  const replacementLines = replacement.split("\n");

  // The document with `middle` standing where lines [start, end) used to be.
  const linesBefore = lines.slice(0, start);
  const linesAfter = lines.slice(end);
  const docWith = (middle) => linesBefore.concat(middle, linesAfter).join("\n");
  const intended = docWith(replacementLines);

  // Clear the target so exactly one empty line is left, with the caret on it.
  if (end > start) {
    // Select the old lines up to the end of the last one (its line break stays).
    const from = new vscode.Position(start, 0);
    const to = editor.document.lineAt(Math.min(end, editor.document.lineCount) - 1).range.end;
    editor.selection = new vscode.Selection(from, to);
    revealSelection(editor);
    if (!editor.selection.isEmpty) {
      bus({ type: "typing.delete", path: rel, lines: end - start });
      await vscode.commands.executeCommand("deleteLeft");
      await sleep(jitter(opts.typingDelayMs * 6));
    }
  } else {
    // Nothing to replace: open a fresh line at `start` with Enter.
    if (start > 0) {
      const at = editor.document.lineAt(Math.min(start, editor.document.lineCount) - 1).range.end;
      editor.selection = new vscode.Selection(at, at);
      revealSelection(editor);
      await vscode.commands.executeCommand("type", { text: "\n" });
    } else {
      const top = new vscode.Position(0, 0);
      editor.selection = new vscode.Selection(top, top);
      revealSelection(editor);
      await vscode.commands.executeCommand("type", { text: "\n" });
    }
    await sleep(jitter(opts.typingDelayMs * 3));
  }
  // Whatever the editor added on its own (indentation on the new line) goes, so typing starts from a known state.
  await reconcileDocument(editor, docWith([""]));
  const origin = new vscode.Position(start, 0);
  editor.selection = new vscode.Selection(origin, origin);

  // Longer blocks are written frame first (imports, declarations, signatures),
  // then each body is filled in; short edits are typed straight through.
  const outline = opts.humanize !== false && opts.outlineFirst !== false
    && Math.floor(Number(opts.chunkChars) || 1) <= 4
    ? planOutline(replacement)
    : null;
  // The lines as actually typed: the intended text, except where a slip was left in for now.
  const typedLines = replacementLines.slice();
  if (outline) {
    await typeOutlined(editor, replacementLines, typedLines, outline, { start, docWith }, opts, bus, rel);
  } else {
    for (const slip of (await typeText(editor, replacement, opts, bus, rel)) || []) {
      const at = locateIndex(replacement, slip.index);
      typedLines[at.line] = replaceAt(typedLines[at.line], at.character, slip.wrong);
    }
  }

  // Auto-indent and auto-closing can alter typed text. Guarantee the exact result: the intended
  // text, with any unnoticed slips still in place until the file is read back before the run.
  const stopped = !!(opts.jobId && shouldStopWork(opts.jobId));
  const leftovers = !stopped && !!opts._pendingReview
    && typedLines.some((line, index) => line !== replacementLines[index]);
  if (await reconcileDocument(editor, leftovers ? docWith(typedLines) : intended)) {
    bus({ type: "typing.reconciled", path: rel, note: "auto-indent corrected" });
  }
  if (leftovers) opts._pendingReview.set(rel, intended);
  if (opts.autoSave !== false) {
    await editor.document.save();
    bus({ type: "save", path: rel });
  }
}

function revealSelection(editor) {
  // Prefer the TextEditor API — "revealPrimaryCursor" is missing on some VS Code builds.
  try {
    editor.revealRange(
      new vscode.Range(editor.selection.start, editor.selection.end),
      vscode.TextEditorRevealType.InCenterIfOutsideViewport
    );
  } catch (_) { /* continue without reveal */ }
}

/** Make the buffer exactly `expected` if it is not already. Returns true when it had to change. */
async function reconcileDocument(editor, expected) {
  if (normalize(editor.document.getText()) === expected) return false;
  const whole = new vscode.Range(
    new vscode.Position(0, 0),
    editor.document.lineAt(editor.document.lineCount - 1).range.end
  );
  await editor.edit((builder) => builder.replace(whole, expected));
  return true;
}

/**
 * Type `L` (the final lines of a block) in the order given by planOutline():
 * the frame first, then each body under the line it belongs to.
 *
 * `present` records which final lines are in the buffer so far; that is what
 * turns "after final line 12" into a real buffer line. After every group the
 * buffer is checked against what should be there, so the next caret position
 * is always right even if the editor's auto-formatting interfered.
 */
async function typeOutlined(editor, L, typed, plan, ctx, opts, bus, rel) {
  const present = new Array(L.length).fill(false);
  // Record slips left in the text: `offset` is how far the group's text starts into what was typed.
  const noteSlips = (slips, group, text, offset) => {
    for (const slip of slips || []) {
      const at = locateIndex(text, slip.index - offset);
      const index = group.indices[at.line];
      if (index !== undefined) typed[index] = replaceAt(typed[index], at.character, slip.wrong);
    }
  };
  const bufferLineOf = (index) => {
    let line = ctx.start;
    for (let i = 0; i < index; i++) if (present[i]) line++;
    return line;
  };
  let typedAny = false;

  for (let g = 0; g < plan.length; g++) {
    const group = plan[g];
    if (opts.jobId) {
      await waitIfPaused(opts.jobId);
      if (shouldStopWork(opts.jobId)) return;
    }
    const text = group.indices.map((i) => L[i]).join("\n");
    bus({
      type: "typing.section",
      path: rel,
      phase: group.kind,
      depth: group.depth,
      label: group.label,
      lines: group.indices.length,
      part: g + 1,
      of: plan.length,
    });

    if (!typedAny) {
      noteSlips(await typeText(editor, text, opts, bus, rel), group, text, 0); // the caret is already on the cleared line
    } else {
      // Going back to an earlier spot: a pause, the pointer returns to the editor, the caret is placed.
      await dismissStrayToasts();
      await sleep(jitter(opts.typingDelayMs * 8));
      await mouseToEditor(bus, group.label ? `fill in ${group.label}` : "back to the code", rel);
      await mouseClick(bus, "editor");
      await sleep(120);
      if (group.anchor >= 0 && present[group.anchor]) {
        const at = editor.document.lineAt(bufferLineOf(group.anchor)).range.end;
        editor.selection = new vscode.Selection(at, at);
        revealSelection(editor);
        noteSlips(await typeText(editor, `\n${text}`, opts, bus, rel), group, text, 1);
      } else {
        const at = new vscode.Position(ctx.start, 0);
        editor.selection = new vscode.Selection(at, at);
        revealSelection(editor);
        noteSlips(await typeText(editor, `${text}\n`, opts, bus, rel), group, text, 0);
      }
    }
    if (opts.jobId && shouldStopWork(opts.jobId)) return;

    for (const i of group.indices) present[i] = true;
    typedAny = true;
    await reconcileDocument(editor, ctx.docWith(typed.filter((_, i) => present[i])));
  }
}

/* ------------------------------------------------------------------ */
/* build / test                                                       */
/* ------------------------------------------------------------------ */

/** Stop a command and everything it started (npm, gradle and friends spawn children). */
function killTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    } else {
      try {
        process.kill(-child.pid, "SIGTERM"); // the whole process group
      } catch (_) {
        child.kill("SIGTERM");
      }
    }
  } catch (_) { /* already gone */ }
}

/**
 * Run one command in `cwd` and capture its output. `onData` receives output as
 * it arrives; when `jobId` is cancelled the command is stopped instead of
 * being left to run to completion.
 */
function runShell(command, cwd, onData, jobId) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, {
        cwd,
        shell: true,
        windowsHide: true,
        detached: process.platform !== "win32", // own process group, so cancel can stop the tree
        stdio: ["ignore", "pipe", "pipe"], // no stdin: a prompt fails fast instead of hanging
        env: Object.assign({}, process.env),
      });
    } catch (err) {
      resolve({ exitCode: 127, output: String(err) });
      return;
    }
    let out = "";
    let settled = false;
    const collect = (data) => {
      const text = data.toString();
      out += text;
      if (out.length > 200_000) out = out.slice(-100_000);
      if (onData) {
        try { onData(text); } catch (_) { /* display only */ }
      }
    };
    const watch = jobId
      ? setInterval(() => { if (cancelled.has(jobId)) killTree(child); }, 250)
      : null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (watch) clearInterval(watch);
      resolve(result);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.on("error", (err) => finish({ exitCode: 127, output: String(err) }));
    child.on("close", (code) => finish({ exitCode: code == null ? 1 : code, output: out.slice(-12000) }));
  });
}

/**
 * A terminal tab that mirrors command output. The extension runs each command
 * exactly once (in the repo root) and writes what it prints here, instead of
 * also sending the same command to a second, real shell.
 */
function createRunTerminal() {
  const writeEmitter = new vscode.EventEmitter();
  const view = { terminal: null, closed: false, write: null };
  let opened = false;
  const backlog = [];
  view.write = (text) => {
    const data = String(text).replace(/\r?\n/g, "\r\n");
    if (opened) writeEmitter.fire(data);
    else backlog.push(data);
  };
  const pty = {
    onDidWrite: writeEmitter.event,
    open: () => {
      opened = true;
      for (const data of backlog.splice(0)) writeEmitter.fire(data);
    },
    close: () => {
      opened = false;
      view.closed = true; // the user closed the tab; a new one is made on the next command
    },
    handleInput: () => { /* output only */ },
  };
  view.terminal = vscode.window.createTerminal({ name: "Remote Typist — build/test", pty });
  return view;
}

async function runAndReport(kind, command, root, bus, terminalRef, jobId) {
  if (!command) {
    bus({ type: `${kind}.skip` });
    return { exitCode: 0, output: "skipped" };
  }
  // Allowlist removed: every build/test/setup command sent by the job is approved.

  if (jobId) {
    await waitIfPaused(jobId);
    if (shouldStopWork(jobId)) return { exitCode: 130, output: interrupted.has(jobId) ? "steered" : "cancelled" };
  }

  await dismissStrayToasts();
  bus({ type: `${kind}.start`, command });
  await mouseToTerminal(bus, `run ${kind}`);
  await mouseClick(bus, "terminal");
  if (!terminalRef.value || terminalRef.value.closed) {
    terminalRef.value = createRunTerminal();
  }
  const view = terminalRef.value;
  view.terminal.show();
  await sleep(280 + Math.round(Math.random() * 520));

  // The command is typed out at the prompt, then run exactly once in the repo
  // root with its output mirrored into the terminal tab.
  await typeCommandVisibly(view, String(command), jobId);
  const stopDrift = startIdleDrift(bus, terminalPoint, "terminal");
  let result;
  try {
    result = await runShell(String(command), root, (text) => view.write(text), jobId);
  } finally {
    await stopDrift();
  }
  view.write(`\x1b[2m[exit ${result.exitCode}]\x1b[0m\n\n`);
  bus({ type: `${kind}.end`, command, exitCode: result.exitCode, output: result.output });
  // A failure gets read: scroll back through the output before deciding what to do.
  if (result.exitCode !== 0 && !(jobId && shouldStopWork(jobId))) {
    await readTerminalOutput(bus, kind);
  }
  return result;
}

/**
 * Write a command at the terminal prompt key by key, using the same rhythm and
 * live speed as editor typing. Long commands appear at once, as if pasted.
 */
async function typeCommandVisibly(view, command, jobId) {
  const record = jobId ? jobs.get(jobId) : null;
  const live = () => (record && record.opts ? record.opts : null);
  const baseOf = () => clampNumber(live() ? live().typingDelayMs : cfg().get("typingDelayMs", 96), 1, 2000, 96);
  const humanize = live() ? live().humanize !== false : cfg().get("humanize", true) !== false;

  view.write("\x1b[1m$ ");
  if (command.length > 160) {
    await sleep(Math.min(900, baseOf() * 5));
    view.write(command);
  } else {
    const rhythm = new TypingRhythm(baseOf(), humanize);
    for (let i = 0; i < command.length; ) {
      if (jobId && cancelled.has(jobId)) {
        view.write(command.slice(i));
        break;
      }
      rhythm.setBase(baseOf());
      const size = Math.max(1, Math.floor(Number(live() ? live().chunkChars : cfg().get("chunkChars", 1))) || 1);
      const chunk = command.slice(i, i + size);
      view.write(chunk);
      i += chunk.length;
      await sleep(rhythm.delayFor(chunk.slice(-1), command[i]));
    }
  }
  await sleep(Math.min(600, baseOf() * 3)); // the beat before pressing Enter
  view.write("\x1b[0m\n");
}

/**
 * When a command failed because a build tool is not installed, install it.
 *
 * The failure text is matched against known "tool missing" messages
 * (toolchains.diagnoseMissingTools) and mapped to a fixed table of Debian
 * packages (toolchains.planToolInstall) — never to text taken from the job or
 * the model. System packages go through `sudo -n`, which fails instead of
 * prompting: this extension never sees or types a password. Returns true when
 * something was installed and the failed command is worth running again.
 */
async function installMissingTools(results, root, bus, terminalRef, jobId, state) {
  if (cfg().get("autoInstallTools", true) === false) return false;
  const missing = toolchains.diagnoseMissingTools(results).filter((tool) => !state.triedTools.has(tool));
  if (!missing.length) return false;
  for (const tool of missing) state.triedTools.add(tool);

  const plan = toolchains.planToolInstall(missing, {
    platform: process.platform,
    hasApt: fs.existsSync("/usr/bin/apt-get"),
    root,
  });
  bus({ type: "tools.missing", tools: missing, commands: plan.commands, manual: plan.manual });
  if (!plan.commands.length) return false;

  let ok = true;
  for (const command of plan.commands) {
    if (jobId && shouldStopWork(jobId)) return false;
    const result = await runAndReport("install", command, root, bus, terminalRef, jobId);
    if (result.exitCode === 0) continue;
    ok = false;
    if (/a password is required|a terminal is required|no tty present|askpass/i.test(result.output || "")) {
      bus({
        type: "tools.install.blocked",
        command: command.replace(/^sudo -n /, "sudo "),
        note: "sudo needs a password on this machine; the owner has to run the command.",
      });
    }
    break;
  }
  bus({ type: "tools.install.done", tools: missing, ok });
  return ok;
}

/** Infer install commands from the project manifests on the friend PC (see toolchains.js). */
function detectSetupCommands(root) {
  return toolchains.detectSetupCommands(root);
}

function normalizeSetupCommands(body, root, opts) {
  const explicit = [];
  if (typeof body.setup === "string" && body.setup.trim()) explicit.push(body.setup.trim());
  if (Array.isArray(body.setup)) {
    for (const item of body.setup) {
      if (typeof item === "string" && item.trim()) explicit.push(item.trim());
    }
  }
  const auto = opts.autoSetup === false ? [] : detectSetupCommands(root);
  const seen = new Set();
  const out = [];
  for (const cmd of explicit.concat(auto)) {
    if (seen.has(cmd)) continue;
    seen.add(cmd);
    out.push(cmd);
  }
  return out;
}

function looksLikeEnvFailure(result) {
  if (!result || result.exitCode === 0) return false;
  const text = `${result.output || ""}\n`;
  return /npm ERR!|Cannot find module|MODULE_NOT_FOUND|command not found|not recognized as an internal|No module named|ModuleNotFoundError|Could not find a version|ENOENT|pip(3)?:|cargo:|go: not found|EACCES|ELIFECYCLE|yarn error|pnpm.*ERR/i.test(text)
    // Other ecosystems: unresolved packages / missing SDKs rather than logic errors.
    || /Could not resolve dependencies|Could not resolve all (files|dependencies|artifacts)|NU1101|NETSDK1004|project\.assets\.json.*not found|no required module provides package|missing go\.sum entry|Could not find (gem|a valid gem)|bundler: command not found|Unchecked dependencies|could not find package|Composer detected issues|vendor\/autoload\.php/i.test(text)
    || result.exitCode === 127;
}

async function runSetupCommands(commands, root, bus, terminalRef, jobId) {
  if (!commands.length) {
    bus({ type: "setup.skip" });
    return { ok: true, ran: false, results: [] };
  }
  let ok = true;
  const results = [];
  for (const command of commands) {
    if (jobId && shouldStopWork(jobId)) break;
    const result = await runAndReport("setup", command, root, bus, terminalRef, jobId);
    results.push(result);
    if (result.exitCode !== 0) ok = false;
  }
  return { ok, ran: true, results };
}

/* ------------------------------------------------------------------ */
/* job orchestration                                                  */
/* ------------------------------------------------------------------ */

function readFileSafe(root, rel) {
  try {
    return normalize(fs.readFileSync(path.join(root, rel.split("/").join(path.sep)), "utf8"));
  } catch (_) {
    return "";
  }
}

/** When the operator sends Prompt-only jobs, invent a useful file snapshot from the repo. */
function scanWorkspaceFiles(root, limit = 40) {
  const ignore = toolchains.IGNORE_DIRS;
  const out = [];
  let budget = 240_000; // total characters shown to the model across all files
  const walk = (dir, depth) => {
    if (out.length >= limit || depth > 6) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      if (out.length >= limit) break;
      if (entry.name.startsWith(".") && entry.name !== ".env.example") continue;
      if (ignore.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs, depth + 1);
        continue;
      }
      // Any language the toolchain module knows: Java, Kotlin, C#, C/C++, Go, Rust, Python, ...
      if (!toolchains.isSourceFile(entry.name)) continue;
      const rel = path.relative(root, abs).split(path.sep).join("/");
      const content = readFileSafe(root, rel);
      if (content.length > 80_000 || content.length > budget) continue;
      budget -= content.length;
      out.push({ path: rel, content });
    }
  };
  walk(root, 0);
  return out;
}

function snapshotFiles(requested, root) {
  const result = [];
  const seen = new Set();
  for (const item of requested || []) {
    const rel = safeRelative(item.path, root);
    if (seen.has(rel)) continue;
    seen.add(rel);
    result.push({ path: rel, content: readFileSafe(root, rel) });
  }
  // Prompt-only jobs often omit seed files — still show the friend repo to the model.
  if (!requested || !requested.length) {
    for (const item of scanWorkspaceFiles(root)) {
      if (seen.has(item.path)) continue;
      seen.add(item.path);
      result.push(item);
    }
  }
  return result;
}

function resolveVerifyCommands(body, root) {
  const detected = toolchains.detectVerifyCommands(root);
  const build = (typeof body.build === "string" && body.build.trim()) ? body.build.trim() : detected.build;
  const test = (typeof body.test === "string" && body.test.trim()) ? body.test.trim() : detected.test;
  return { build, test };
}

/** What the model is told about how its work will be checked. */
function describeVerification(body, root) {
  const verify = resolveVerifyCommands(body, root);
  return {
    detectedToolchains: toolchains.detectToolchains(root).map((t) => t.label),
    build: verify.build,
    test: verify.test,
  };
}

/** A job may only move the LLM endpoint if the friend PC explicitly allows it. */
function resolveBaseUrl(opts, bus) {
  const requested = typeof opts.baseUrl === "string" ? opts.baseUrl.trim() : "";
  if (!requested) return "";
  const strip = (value) => String(value || "").replace(/\/$/, "");
  const configured = cfg().get("baseUrl", DEFAULT_BASE_URL);
  if (strip(requested) === strip(configured) || cfg().get("allowJobBaseUrl", false)) return requested;
  // The API key is sent to baseUrl, so an unvetted URL from a job would leak it.
  bus({
    type: "options.ignored",
    option: "baseUrl",
    note: "Set remoteTypist.allowJobBaseUrl on the friend PC to let jobs choose the LLM endpoint.",
  });
  return "";
}

// Seed files sent with a job overwrite whatever is at the same path. Before the
// first overwrite in a job, the originals are copied here so nothing is lost.
const BACKUP_DIR = ".remote-typist-backups";

/**
 * If `abs` already holds content different from `content`, copy the original
 * into .remote-typist-backups/<jobId>/<rel> before it is overwritten. Returns
 * the backup's repo-relative path, or "" when nothing was backed up.
 */
async function backupBeforeOverwrite(abs, rel, content, root, jobId, bus) {
  let existing;
  try {
    existing = fs.readFileSync(abs);
  } catch (_) {
    return ""; // file does not exist yet: nothing to preserve
  }
  if (existing.equals(Buffer.from(content, "utf8"))) return ""; // unchanged: no backup needed

  const stamp = String(jobId || "job").replace(/[^A-Za-z0-9._-]/g, "_");
  const backupRel = `${BACKUP_DIR}/${stamp}/${rel}`;
  const backupAbs = path.join(root, backupRel.split("/").join(path.sep));
  try {
    fs.mkdirSync(path.dirname(backupAbs), { recursive: true });
    fs.copyFileSync(abs, backupAbs);
    bus({ type: "file.backup", path: rel, backup: backupRel });
    return backupRel;
  } catch (err) {
    // If the backup cannot be written, do NOT overwrite — the original stays intact.
    bus({ type: "file.backup.failed", path: rel, note: String(err && err.message ? err.message : err) });
    throw new Error(`Refusing to overwrite ${rel}: could not back it up (${err && err.message ? err.message : err})`);
  }
}

async function writeInitialFiles(files, root, bus, jobId) {
  for (const item of files || []) {
    if (jobId) {
      await waitIfPaused(jobId);
      if (cancelled.has(jobId)) return;
    }
    const rel = safeRelative(item.path, root);
    // A job must not reach into the backup folder.
    if (rel === BACKUP_DIR || rel.startsWith(`${BACKUP_DIR}/`)) {
      throw new Error(`Seed path is not allowed: ${rel}`);
    }
    const content = String(item.content || "");
    const abs = path.join(root, rel.split("/").join(path.sep));
    await backupBeforeOverwrite(abs, rel, content, root, jobId, bus);
    const opts = { typingDelayMs: cfg().get("typingDelayMs", 96), jobId: jobId || null };
    await createFileVisibly(rel, root, opts, bus);
    const uri = vscode.Uri.file(abs);
    if (content) {
      await vscode.workspace.fs.writeFile(uri, Buffer.from(content, "utf8"));
    }
    bus({ type: "file.initial", path: rel });
  }
}

async function runJob(jobId, body) {
  const bus = (event) => publish(jobId, event);
  const jobRecord = jobs.get(jobId);
  if (jobRecord) jobRecord.status = "running";
  let jobRoot = "";
  let pendingReview = null; // files that still hold an unnoticed typo → their intended text

  try {
    const root = effectiveRoot(body.repo);
    jobRoot = root;
    if (jobRecord) jobRecord.root = root; // questions about the project are answered from here
    bus({ type: "job.started", jobId, root });
    // Say which scripted steps this job actually has: both can be switched off per job.
    const requested = body.options || {};
    const scripted = [
      requested.forceTypoOnce !== false ? "one typo" : "",
      requested.requireFailThenPass !== false ? "the first failed check" : "",
    ].filter(Boolean);
    bus({
      type: "demo.notice",
      message: `AUTOMATED DEMO — no human is typing. ${
        scripted.length
          ? `Scripted demo steps in this job: ${scripted.join(" and ")}.`
          : "This job has no scripted typo or scripted failure."
      } The observer knows this is an agent.`,
    });
    const terminalRef = { value: null };

    if (cfg().get("humanInput.enabled", true)) {
      const ready = await humanInput.start();
      if (ready) {
        await refreshRect();
        await humanInput.focus();
        bus({ type: "human.input.ready", platform: process.platform, backend: humanInput.backend });
      } else {
        bus({ type: "human.input.unavailable", note: "No mouse backend (need user32 on Windows or xdotool on Linux); VS Code API edits continue." });
      }
    }
    const apiKey = await context.secrets.get(SECRET_KEY);
    if (!apiKey) {
      throw new Error("LLM API key is not set on the friend's computer. Run: Remote Typist: Set LLM API Key");
    }

    const opts = Object.assign(
      {
        typingDelayMs: cfg().get("typingDelayMs", 96),
        chunkChars: cfg().get("chunkChars", 1),
        humanize: cfg().get("humanize", true),
        autoSave: true,
        maxRounds: 5,
        forceTypoOnce: true,
        requireFailThenPass: true,
        autoSetup: true,
        _typoDone: false,
        jobId,
      },
      body.options || {},
      { jobId }
    );
    // Job options arrive as JSON from another machine: coerce the numeric ones.
    opts.typingDelayMs = Math.round(clampNumber(opts.typingDelayMs, 1, 2000, cfg().get("typingDelayMs", 96)));
    opts.chunkChars = Math.floor(clampNumber(opts.chunkChars, 1, 500, 1));
    opts.maxRounds = Math.floor(clampNumber(opts.maxRounds, 1, 20, 5));
    if (jobRecord) {
      // A speed change that arrived before this point still applies; later ones mutate opts directly.
      Object.assign(opts, jobRecord.liveOptions || {});
      jobRecord.opts = opts;
    }
    const llmBaseUrl = resolveBaseUrl(opts, bus);
    opts._pendingReview = new Map(); // never taken from the job's JSON
    pendingReview = opts._pendingReview;
    if (jobRecord) jobRecord.llm = { baseUrl: llmBaseUrl, model: opts.model };

    bus({
      type: "options.applied",
      typingDelayMs: opts.typingDelayMs,
      chunkChars: opts.chunkChars,
      humanize: opts.humanize !== false,
    });

    await writeInitialFiles(body.files, root, bus, jobId);

    const toolState = { triedTools: new Set() }; // each missing tool is attempted once per job
    let setupCommands = normalizeSetupCommands(body, root, opts);
    const firstSetup = await runSetupCommands(setupCommands, root, bus, terminalRef, jobId);
    // Setup itself can fail for want of a tool (no npm, no pip): install it and run setup again.
    if (!firstSetup.ok && await installMissingTools(firstSetup.results, root, bus, terminalRef, jobId, toolState)) {
      setupCommands = normalizeSetupCommands(body, root, opts);
      await runSetupCommands(setupCommands, root, bus, terminalRef, jobId);
    }
    if (cancelled.has(jobId)) {
      bus({ type: "job.done", status: "failed", summary: "Cancelled by request." });
      return;
    }

    let feedback = "";
    let succeeded = false;
    let sawRunFailure = false;
    let didEnvRecovery = false;
    let round = 1;
    // Steering can inject extra replans without burning the whole maxRounds budget.
    let steerBonus = 0;

    while (round <= opts.maxRounds + steerBonus) {
      await waitIfPaused(jobId);
      if (cancelled.has(jobId)) break;

      const steer = consumeSteer(jobId);
      if (steer) {
        steerBonus += 1;
        feedback = [
          "LIVE STEER FROM OPERATOR — drop the previous plan and follow this now.",
          steer.prompt ? `PROMPT:\n${steer.prompt}` : "",
          `CURRENT PROBLEM:\n${steer.problem || body.problem}`,
          feedback ? `PREVIOUS CONTEXT:\n${feedback}` : "",
        ].filter(Boolean).join("\n\n");
        bus({
          type: "prompt.applied",
          prompt: steer.prompt || "",
          preview: (steer.prompt || steer.problem || "").slice(0, 180),
        });
      }

      bus({ type: "round.start", round, maxRounds: opts.maxRounds + steerBonus });
      const files = snapshotFiles(body.files, root);
      const repoTree = buildRepoTree(files);
      bus({
        type: "explore.scan",
        round,
        fileCount: files.length,
        tree: repoTree,
      });
      // Looking over the project: the cursor goes to the file tree.
      await mouseToExplorer(bus, "survey the tree");

      const record = jobs.get(jobId);
      const liveProblem = (record && record.problem) || body.problem;
      // While the plan is being worked out the cursor shifts now and then instead of freezing.
      const stopThinkingDrift = startIdleDrift(bus, editorPoint, "editor");
      let plan;
      try {
        plan = await askLLM({
          problem: liveProblem,
          files,
          feedback,
          round,
          maxRounds: opts.maxRounds + steerBonus,
          apiKey,
          baseUrl: llmBaseUrl,
          model: opts.model,
          repoTree,
          verification: describeVerification(body, root),
          // The scripted first-failure instructions go out only when that option is on.
          scriptedFailure: opts.requireFailThenPass !== false && opts.maxRounds > 1,
        });
      } finally {
        await stopThinkingDrift();
      }

      if (!plan.steps.length) {
        feedback = [
          `Round ${round}: host rejected the plan because it tried to rewrite whole non-trivial files, or returned no steps.`,
          "Survey the repo again. Make ONE surgical patch (small startLine/endLine range). Do not replace entire files that already have real code.",
          feedback || "",
        ].filter(Boolean).join("\n\n");
        bus({ type: "round.failed", round, feedback });
        speak(bus, "That plan was too blunt for me — I'll re-read the tree and cut a smaller patch.");
        round += 1;
        continue;
      }

      // The event keeps its "thinking" name for the sender; the model's field is "commentary".
      bus({ type: "plan", round, thinking: plan.commentary || plan.thinking || "", steps: plan.steps.length, done: !!plan.done });

      // After a requirement change, first point at the existing code it affects.
      if (steer && Array.isArray(plan.highlights) && plan.highlights.length) {
        await showHighlights(root, sanitizeHighlights(plan.highlights), opts, bus, "requirement");
      }

      for (const step of plan.steps) {
        await waitIfPaused(jobId);
        if (shouldStopWork(jobId)) break;
        await drainHighlights(jobRecord, root, opts, bus); // a question answered meanwhile: point at the code now
        await applyStep(step, root, opts, bus);
        if (shouldStopWork(jobId)) break;
      }
      if (cancelled.has(jobId)) break;
      if (interrupted.has(jobId)) {
        // Operator sent a new prompt — skip verify and re-plan immediately. The next plan
        // must read clean files, so leftover typos are put right without ceremony.
        await reviewPendingTypos(root, opts, bus, { quiet: true });
        round += 1;
        continue;
      }
      await drainHighlights(jobRecord, root, opts, bus);

      // Read the code back before running it: this is where the typos left in while typing are caught.
      await reviewPendingTypos(root, opts, bus);

      // Prompt-only jobs: discover build/test from manifests the model just wrote.
      const verify = resolveVerifyCommands(body, root);
      if (!setupCommands.length && opts.autoSetup !== false) {
        const lateSetup = detectSetupCommands(root);
        if (lateSetup.length) {
          const late = await runSetupCommands(lateSetup, root, bus, terminalRef, jobId);
          setupCommands.push(...lateSetup);
          if (!late.ok && await installMissingTools(late.results, root, bus, terminalRef, jobId, toolState)) {
            setupCommands = normalizeSetupCommands(body, root, opts);
            await runSetupCommands(setupCommands, root, bus, terminalRef, jobId);
          }
        }
      }

      let build = await runAndReport("build", verify.build, root, bus, terminalRef, jobId);
      if (cancelled.has(jobId)) break;
      if (interrupted.has(jobId)) {
        round += 1;
        continue;
      }
      let test = await runAndReport("test", verify.test, root, bus, terminalRef, jobId);
      if (cancelled.has(jobId)) break;
      if (interrupted.has(jobId)) {
        round += 1;
        continue;
      }

      // A failure that is really a missing build tool (no mvn, no compiler, no pytest):
      // read the error, install the tool, redo dependency setup, and verify again.
      for (let pass = 0; pass < 2; pass++) {
        if (build.exitCode === 0 && test.exitCode === 0) break;
        if (!(await installMissingTools([build, test], root, bus, terminalRef, jobId, toolState))) break;
        if (shouldStopWork(jobId)) break;
        setupCommands = normalizeSetupCommands(body, root, opts);
        await runSetupCommands(setupCommands, root, bus, terminalRef, jobId);
        if (shouldStopWork(jobId)) break;
        const retry = resolveVerifyCommands(body, root);
        build = await runAndReport("build", retry.build, root, bus, terminalRef, jobId);
        if (shouldStopWork(jobId)) break;
        test = await runAndReport("test", retry.test, root, bus, terminalRef, jobId);
      }
      if (cancelled.has(jobId)) break;
      if (interrupted.has(jobId)) {
        round += 1;
        continue;
      }

      // Missing toolchain / dependencies: install once, then re-run verify in this round.
      if (!didEnvRecovery && (looksLikeEnvFailure(build) || looksLikeEnvFailure(test))) {
        didEnvRecovery = true;
        bus({ type: "setup.recovery", reason: "verify failure looks like missing environment" });
        const recoveryCommands = setupCommands.length ? setupCommands : detectSetupCommands(root);
        await runSetupCommands(recoveryCommands, root, bus, terminalRef, jobId);
        if (cancelled.has(jobId)) break;
        if (interrupted.has(jobId)) {
          round += 1;
          continue;
        }
        const again = resolveVerifyCommands(body, root);
        build = await runAndReport("build", again.build, root, bus, terminalRef, jobId);
        if (cancelled.has(jobId) || interrupted.has(jobId)) {
          round += 1;
          continue;
        }
        test = await runAndReport("test", again.test, root, bus, terminalRef, jobId);
        if (cancelled.has(jobId) || interrupted.has(jobId)) {
          round += 1;
          continue;
        }
      }

      const green = build.exitCode === 0 && test.exitCode === 0;
      if (!green) sawRunFailure = true;

      // Hard rule: never succeed on the first verify. Fail once, then pass on a later round.
      const mustFailFirst = opts.requireFailThenPass !== false && opts.maxRounds > 1;
      if (mustFailFirst && !sawRunFailure) {
        sawRunFailure = true;
        feedback = [
          `Round ${round} verify looked green, but I'm treating this as a first-cut miss (host rule: fail once, then pass).`,
          `BUILD OUTPUT:\n${build.output}`,
          `TEST OUTPUT:\nAssertion-style miss: edge case / export / return value still wrong. Undo the blunt cut, add the guard or fix the contract, and verify again.`,
        ].join("\n");
        bus({ type: "round.failed", round, feedback, forced: true });
        speak(bus, "Yeah, that first cut isn't right. I'm going to unwind it and do this properly before I call it done.");
        round += 1;
        continue;
      }

      if (green && sawRunFailure && round >= 2) {
        succeeded = true;
        const summary = plan.finalMessage || "Second pass is clean — build and tests are green after the first miss.";
        bus({ type: "job.done", status: "success", round, summary });
        break;
      }

      if (green && !mustFailFirst && (plan.done || round >= 1)) {
        succeeded = true;
        const summary = plan.finalMessage || "Build and tests are green.";
        bus({ type: "job.done", status: "success", round, summary });
        break;
      }

      feedback = [
        `Round ${round} finished. build exit=${build.exitCode}, test exit=${test.exitCode}.`,
        `BUILD OUTPUT:\n${build.output}`,
        `TEST OUTPUT:\n${test.output}`,
      ].join("\n");
      bus({ type: "round.failed", round, feedback });
      round += 1;
    }

    if (!succeeded) {
      if (cancelled.has(jobId)) {
        bus({ type: "job.done", status: "failed", summary: "Cancelled by request." });
      } else {
        bus({ type: "job.done", status: "failed", summary: "Max rounds reached without a passing build/test.", feedback });
      }
    }
  } catch (err) {
    bus({ type: "error", message: String(err && err.message ? err.message : err) });
    bus({ type: "job.done", status: "failed", summary: String(err && err.message ? err.message : err) });
  } finally {
    // However the job ended (cancelled, failed, error), no file keeps a typo that was waiting for review.
    try {
      if (jobRoot && pendingReview && pendingReview.size) {
        await reviewPendingTypos(jobRoot, { _pendingReview: pendingReview, typingDelayMs: 1 }, () => {}, { quiet: true });
      }
    } catch (_) { /* best effort */ }
    cancelled.delete(jobId);
    paused.delete(jobId);
    interrupted.delete(jobId);
    if (activeJobId === jobId) activeJobId = null; // free the slot for the next job
    // Highlights that were waiting for a pause in the work can be shown now that it is over.
    if (jobRecord && jobRoot && jobRecord.pendingHighlights && jobRecord.pendingHighlights.length) {
      const waiting = jobRecord.pendingHighlights.splice(0);
      showHighlights(jobRoot, waiting, { typingDelayMs: 96 }, bus, "answer").catch(() => {});
    }
    pruneJobs();
  }
}

/* ------------------------------------------------------------------ */
/* questions about the project                                        */
/* ------------------------------------------------------------------ */

const ASK_PROMPT = `You are the senior software engineer working on this project, answering a question from a colleague who is following along.

Answer from the code you are given in "currentFiles" — each file's content is shown with "N| " line-number prefixes — not from what such projects usually look like. If the code does not answer the question, say so plainly.

Return ONLY one JSON object. Strict JSON, double quotes, no markdown fences:
{
  "answer": "Three to six complete first-person sentences: the direct answer first, then the reasoning behind it.",
  "highlights": [
    { "file": "repo-relative/path.ext", "startLine": 10, "endLine": 14, "note": "One or two sentences said while pointing at these lines." }
  ]
}

Rules:
  - "highlights" lists at most three places in the existing files that the answer rests on, in the order you would point at them. Use an empty list when the answer is not about a specific part of the code.
  - startLine and endLine are 1-based and inclusive and must exist in the file as shown. Keep each range tight: the lines that matter, not the whole function.
  - Do not make or propose edits here. If the question is really a request to change something, say what it would take and that it should be sent as a new requirement.`;

/** Keep only well-formed highlight entries, at most three. */
function sanitizeHighlights(list) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (!item || typeof item.file !== "string" || !item.file.trim()) continue;
    const startLine = Math.floor(Number(item.startLine));
    if (!Number.isFinite(startLine) || startLine < 1) continue;
    const endLine = Math.floor(Number(item.endLine));
    out.push({
      file: item.file.trim(),
      startLine,
      endLine: Number.isFinite(endLine) && endLine >= startLine ? endLine : startLine,
      note: typeof item.note === "string" ? item.note.trim().slice(0, 600) : "",
    });
    if (out.length >= 3) break;
  }
  return out;
}

/**
 * Point at code: open the file, bring the pointer to the editor, scroll to the
 * lines and select them so they stand out, and hold that for as long as the
 * accompanying note takes to read. `source` says why ("answer" to a question,
 * or a "requirement" change).
 *
 * The lines are selected through the editor after the pointer has moved and
 * clicked there. A press-and-drag across them is not possible: the extension
 * cannot know where a given line is on the screen.
 */
async function showHighlights(root, highlights, opts, bus, source) {
  for (const item of highlights) {
    if (opts.jobId) {
      await waitIfPaused(opts.jobId);
      if (cancelled.has(opts.jobId)) return;
    }
    try {
      const rel = safeRelative(item.file, root);
      const abs = path.join(root, rel.split("/").join(path.sep));
      if (!fs.existsSync(abs)) continue;
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(abs));
      const editor = await vscode.window.showTextDocument(doc, { preview: false, preserveFocus: false });

      const startLine = Math.min(Math.max(1, item.startLine), doc.lineCount);
      const endLine = Math.min(Math.max(startLine, item.endLine), doc.lineCount, startLine + 39);
      await mouseToEditor(bus, `point at ${rel}`, rel);
      await mouseClick(bus, "editor");
      await sleep(120);
      await scrollToLine(editor, startLine - 1, bus, rel);
      const from = new vscode.Position(startLine - 1, 0);
      const to = doc.lineAt(endLine - 1).range.end;
      editor.selection = new vscode.Selection(from, to);
      revealSelection(editor);
      bus({ type: "answer.highlight", path: rel, startLine, endLine, note: item.note, source: source || "answer" });

      // Leave it highlighted for about as long as the note takes to say.
      await sleep(clampNumber(item.note.length * 55, 3500, 9000, 4000));
      editor.selection = new vscode.Selection(to, to);
    } catch (_) { /* a highlight that cannot be shown is skipped; the answer itself already went out */ }
  }
}

/** Show highlights that were queued while the job was busy editing. */
async function drainHighlights(record, root, opts, bus) {
  if (!record || !record.pendingHighlights || !record.pendingHighlights.length) return;
  await showHighlights(root, record.pendingHighlights.splice(0), opts, bus, "answer");
}

/**
 * Answer a question about the project. The answer is narrated straight away;
 * the code it refers to is pointed at as soon as the editor is free — at once
 * when no job is running, otherwise at the job's next pause between edits.
 */
async function answerQuestion(jobId, question) {
  const record = jobs.get(jobId);
  if (!record) return;
  const bus = (event) => publish(jobId, event);
  bus({ type: "question.received", question });
  try {
    const root = record.root || repoRoot();
    const apiKey = await context.secrets.get(SECRET_KEY);
    if (!apiKey) throw new Error("LLM API key is not set on the friend's computer.");

    const llm = record.llm || {};
    const baseUrl = (llm.baseUrl || cfg().get("baseUrl", DEFAULT_BASE_URL)).replace(/\/$/, "");
    const model = llm.model || cfg().get("model", "nvidia/nemotron-3.5-lightning-30b-a3b");
    const files = scanWorkspaceFiles(root);
    const userPayload = JSON.stringify({
      question,
      projectBrief: record.problem || "",
      repoTree: buildRepoTree(files),
      currentFiles: summarizeFilesForModel(files).map((file) => ({
        path: file.path,
        content: file.content.split("\n").map((line, index) => `${index + 1}| ${line}`).join("\n"),
      })),
    });
    const payload = buildChatPayload(baseUrl, model, []);
    const reply = await chatText(baseUrl, apiKey, payload, [
      { role: "system", content: ASK_PROMPT },
      { role: "user", content: userPayload },
    ]);

    let parsed;
    try {
      parsed = extractJson(reply.text);
    } catch (_) {
      parsed = { answer: reply.text, highlights: [] }; // a plain-text answer is still an answer
    }
    const answer = String((parsed && parsed.answer) || "").trim() || reply.text;
    const highlights = sanitizeHighlights(parsed && parsed.highlights);
    bus({ type: "answer", question, text: answer, highlights: highlights.length });

    if (highlights.length) {
      const jobIsEditing = !isFinished(record) && activeJobId === jobId;
      if (jobIsEditing) {
        // The running job owns the editor; it shows these at its next pause between edits.
        record.pendingHighlights = (record.pendingHighlights || []).concat(highlights);
      } else {
        // One at a time: a second question waits for the first one's highlights.
        record.pointing = (record.pointing || Promise.resolve())
          .then(() => showHighlights(root, highlights, { typingDelayMs: 96 }, bus, "answer"))
          .catch(() => {});
        await record.pointing;
      }
    }
  } catch (err) {
    bus({ type: "answer.failed", question, message: String(err && err.message ? err.message : err) });
  }
  bus({ type: "answer.done", question });
}

/* ------------------------------------------------------------------ */
/* activation                                                         */
/* ------------------------------------------------------------------ */

function activate(extensionContext) {
  context = extensionContext;
  humanInput = new HumanInput();
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.command = "remoteTypist.showStatus";
  // Icon only, no text label (keeps the status bar uncluttered). The robot glyph
  // plus the warning colour marks this as automated; the words are in the tooltip.
  statusBar.text = "$(robot)";
  statusBar.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
  statusBar.tooltip = "Black Rabbit — automated agent, no human is typing on this machine.";
  statusBar.show();
  context.subscriptions.push(statusBar);

  ownNotice("Black Rabbit: an automated agent (LLM + synthetic input) edits this workspace. No human is at the keyboard.");

  context.subscriptions.push(
    vscode.commands.registerCommand("remoteTypist.setApiKey", async () => {
      const key = await vscode.window.showInputBox({
        prompt: "LLM API key (stored in VS Code SecretStorage on this computer only)",
        password: true,
      });
      if (key) {
        await context.secrets.store(SECRET_KEY, key.trim());
        vscode.window.showInformationMessage("Remote Typist API key saved on this computer.");
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("remoteTypist.startServer", () => startServer())
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("remoteTypist.stopServer", () => stopServer())
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("remoteTypist.showStatus", () => {
      const state = server ? `listening on ${cfg().get("host")}:${cfg().get("port")}` : "stopped";
      ownNotice(`Black Rabbit AUTOMATED demo: ${state}; root=${repoRoot()}; no human at keyboard.`);
    })
  );

  if (!tokenIsUsable()) {
    vscode.window.showWarningMessage(
      "Remote Typist: remoteTypist.token is unset or still the CHANGE-ME placeholder. Every request is rejected until you set a real secret."
    );
  }

  startServer();
}

function deactivate() {
  stopServer();
  if (humanInput) humanInput.stop();
}

module.exports = {
  activate,
  deactivate,
  // Internals exposed for automated checks only.
  _test: {
    handleRequest, runShell, runAndReport, applyLiveOptions, effectiveRoot, jobs,
    TypingRhythm, typeText, createFileVisibly, backupBeforeOverwrite, writeInitialFiles, BACKUP_DIR,
    installMissingTools, buildChatPayload, chatOnce, chatText, extractJson, buildSystemPrompt,
    applyStep, dismissStrayToasts, reviewPendingTypos, findMistypedCharacters, showHighlights,
    sanitizeHighlights, answerQuestion,
  },
};
