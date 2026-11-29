/*
 * Exercises the extension's HTTP surface and command runner against a stubbed
 * `vscode` module, so it runs with plain `node --test` (no VS Code needed).
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const Module = require("module");

/* ---------------- vscode stub ---------------- */

const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "rt-ext-"));
const settings = {
  token: "CHANGE-ME",
  port: 0, // the extension's own listener takes any free port; tests use their own server
  host: "127.0.0.1",
  repoRoot: "",
  "humanInput.enabled": false,
  typingDelayMs: 1, // commands are typed into the terminal key by key; keep tests quick
};
const terminals = [];

class EventEmitter {
  constructor() {
    this.listeners = [];
    this.event = (listener) => {
      this.listeners.push(listener);
      return { dispose() {} };
    };
  }
  fire(data) {
    for (const listener of this.listeners) listener(data);
  }
}

const vscodeStub = {
  EventEmitter,
  StatusBarAlignment: { Right: 2 },
  ThemeColor: class ThemeColor {
    constructor(id) {
      this.id = id;
    }
  },
  Uri: { file: (fsPath) => ({ fsPath }) },
  workspace: {
    getConfiguration: () => ({
      get: (key, fallback) => (Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : fallback),
    }),
    workspaceFolders: [{ uri: { fsPath: workspaceDir } }],
    // Filesystem API backed by the real disk, like the extension host's.
    fs: {
      stat: async (uri) => {
        const s = fs.statSync(uri.fsPath); // throws if missing, which the code relies on
        return { type: s.isDirectory() ? 2 : 1 };
      },
      writeFile: async (uri, buffer) => {
        fs.mkdirSync(path.dirname(uri.fsPath), { recursive: true });
        fs.writeFileSync(uri.fsPath, buffer);
      },
      readFile: async (uri) => fs.readFileSync(uri.fsPath),
    },
  },
  window: {
    createStatusBarItem: () => ({ show() {}, text: "", command: "" }),
    showInformationMessage: () => {},
    showWarningMessage: () => {},
    showErrorMessage: () => {},
    createTerminal: ({ name, pty }) => {
      const terminal = { name, output: "", show() {} };
      pty.onDidWrite((data) => { terminal.output += data; });
      pty.open();
      terminals.push(terminal);
      return terminal;
    },
  },
  commands: {
    registerCommand: () => ({ dispose() {} }),
    // A minimal editor buffer: enough to check what typing leaves behind.
    executeCommand: async (command, args) => {
      if (command === "type") editorBuffer.text += args.text;
      else if (command === "deleteLeft") {
        editorBuffer.text = editorBuffer.text.slice(0, -1);
        editorBuffer.deletes += 1;
      }
    },
  },
};
const editorBuffer = { text: "", deletes: 0 };

/** Small deterministic PRNG so runs with random slips are repeatable. */
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const originalLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === "vscode") return vscodeStub;
  return originalLoad.call(this, request, ...rest);
};

const extension = require("../extension.js");
const {
  handleRequest, runAndReport, effectiveRoot, TypingRhythm, typeText,
  createFileVisibly, writeInitialFiles, BACKUP_DIR, installMissingTools, buildChatPayload, chatText,
  buildSystemPrompt,
} = extension._test;

/** Replace global fetch with scripted responses; returns the request bodies it saw. */
async function withFakeLlm(responses, run) {
  const realFetch = global.fetch;
  const seen = [];
  global.fetch = async (url, init) => {
    seen.push({ url: String(url), body: JSON.parse(init.body), auth: init.headers.authorization });
    const next = responses.shift();
    return {
      ok: next.status === undefined || next.status < 400,
      status: next.status || 200,
      text: async () => JSON.stringify(next.json || {}),
      json: async () => next.json,
    };
  };
  try {
    return { result: await run(), seen };
  } finally {
    global.fetch = realFetch;
  }
}
const completion = (content, finish_reason, extra = {}) => ({
  json: { choices: [{ message: Object.assign({ role: "assistant", content }, extra.message), finish_reason }], usage: extra.usage || { completion_tokens: 10 } },
});

/* ---------------- harness ---------------- */

// The API key lookup is the first thing a job awaits; holding it keeps the job "running".
let releaseApiKey = () => {};
const fakeContext = {
  subscriptions: [],
  secrets: {
    get: () => new Promise((resolve) => { releaseApiKey = (value) => resolve(value); }),
    store: async () => {},
  },
};

let base = "";
let server;

test.before(async () => {
  extension.activate(fakeContext);
  server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      res.writeHead(500);
      res.end(String(err));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  extension.deactivate();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  Module._load = originalLoad;
});

async function call(method, route, { token, body } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(base + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: await res.json() };
}

async function waitFor(check, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for condition");
}

/* ---------------- tests ---------------- */

test("the CHANGE-ME placeholder token authenticates nobody", async () => {
  settings.token = "CHANGE-ME";
  const res = await call("POST", "/api/job", { token: "CHANGE-ME", body: { problem: "x" } });
  assert.equal(res.status, 401);
  assert.match(res.data.error, /not set/);

  settings.token = "";
  assert.equal((await call("GET", "/api/job/nope", { token: "" })).status, 401);
});

test("health is public but only reveals the repo path to the token holder", async () => {
  settings.token = "s3cret-token";
  const anonymous = await call("GET", "/health");
  assert.equal(anonymous.status, 200);
  assert.deepEqual(anonymous.data, { ok: true, tokenConfigured: true });

  const wrong = await call("GET", "/health", { token: "nope" });
  assert.equal(wrong.data.root, undefined);

  const authed = await call("GET", "/health", { token: "s3cret-token" });
  assert.equal(authed.data.root, workspaceDir);
});

test("a wrong token is rejected", async () => {
  settings.token = "s3cret-token";
  const res = await call("POST", "/api/job", { token: "s3cret-tokeN", body: { problem: "x" } });
  assert.equal(res.status, 401);
  assert.equal(res.data.error, "invalid bearer token");
});

test("job lifecycle: single slot, live speed, pause/resume, then locked after finish", async () => {
  settings.token = "s3cret-token";
  const token = "s3cret-token";

  const created = await call("POST", "/api/job", { token, body: { problem: "do a thing", options: { typingDelayMs: "40" } } });
  assert.equal(created.status, 202);
  const id = created.data.jobId;

  // Only one job at a time.
  const second = await call("POST", "/api/job", { token, body: { problem: "another" } });
  assert.equal(second.status, 409);
  assert.equal(second.data.jobId, id);

  await waitFor(async () => (await call("GET", `/api/job/${id}`, { token })).data.status === "running");

  // Speed change from the sender: validated, clamped, and visible in status.
  const bad = await call("POST", `/api/job/${id}/options`, { token, body: { typingDelayMs: "fast" } });
  assert.equal(bad.status, 400);
  const speed = await call("POST", `/api/job/${id}/options`, { token, body: { typingDelayMs: 25, chunkChars: 9999 } });
  assert.equal(speed.status, 200);
  assert.deepEqual(speed.data.options, { typingDelayMs: 25, chunkChars: 500 });

  // Pause and resume.
  assert.equal((await call("POST", `/api/job/${id}/pause`, { token })).status, 202);
  const whilePaused = await call("GET", `/api/job/${id}`, { token });
  assert.equal(whilePaused.data.status, "paused");
  assert.equal(whilePaused.data.paused, true);
  assert.equal((await call("POST", `/api/job/${id}/resume`, { token })).status, 202);
  assert.equal((await call("GET", `/api/job/${id}`, { token })).data.status, "running");

  // Let the job continue; with no API key it fails cleanly.
  releaseApiKey();
  await waitFor(async () => (await call("GET", `/api/job/${id}`, { token })).data.status === "failed");
  const finished = await call("GET", `/api/job/${id}`, { token });
  assert.equal(finished.data.options.typingDelayMs, 25, "live speed change survived into the job options");
  assert.equal(finished.data.paused, false);

  // A finished job can no longer be controlled...
  for (const action of ["pause", "resume", "cancel"]) {
    assert.equal((await call("POST", `/api/job/${id}/${action}`, { token })).status, 409, action);
  }
  assert.equal((await call("POST", `/api/job/${id}/options`, { token, body: { typingDelayMs: 10 } })).status, 409);
  assert.equal((await call("POST", `/api/job/${id}/steer`, { token, body: { prompt: "x" } })).status, 409);

  // ...and the slot is free again.
  const next = await call("POST", "/api/job", { token, body: { problem: "next" } });
  assert.equal(next.status, 202);
  await waitFor(async () => (await call("GET", `/api/job/${next.data.jobId}`, { token })).data.status === "running");
  releaseApiKey();
  await waitFor(async () => (await call("GET", `/api/job/${next.data.jobId}`, { token })).data.status === "failed");
});

test("a question about the project is answered as narration events, also after the job has ended", async () => {
  settings.token = "s3cret-token";
  const token = "s3cret-token";
  fs.writeFileSync(path.join(workspaceDir, "calc.js"), "function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n");

  // A job that has already finished (it fails for lack of an API key, which is enough here).
  const created = await call("POST", "/api/job", { token, body: { problem: "add two numbers" } });
  const id = created.data.jobId;
  await waitFor(async () => (await call("GET", `/api/job/${id}`, { token })).data.status === "running");
  releaseApiKey();
  await waitFor(async () => (await call("GET", `/api/job/${id}`, { token })).data.status === "failed");

  assert.equal((await call("POST", `/api/job/${id}/ask`, { token, body: { question: "  " } })).status, 400);
  assert.equal((await call("POST", "/api/job/nope/ask", { token, body: { question: "why?" } })).status, 404);

  // The model's reply is scripted; every other request (to this test's own server) goes through.
  const realFetch = global.fetch;
  const llmRequests = [];
  global.fetch = async (url, init) => {
    if (!String(url).endsWith("/chat/completions")) return realFetch(url, init);
    llmRequests.push(JSON.parse(init.body));
    const content = JSON.stringify({
      answer: "add() returns the sum of its two arguments. It is a plain function with no state.",
      highlights: [{ file: "does-not-exist.js", startLine: 1, endLine: 2, note: "skipped: no such file" }],
    });
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content }, finish_reason: "stop" }], usage: {} }) };
  };
  try {
    const asked = await call("POST", `/api/job/${id}/ask`, { token, body: { question: "What does add() do?" } });
    assert.equal(asked.status, 202);
    const since = asked.data.events;
    assert.ok(since > 0, "tells the caller where the answer's events start");

    const record = extension._test.jobs.get(id);
    await waitFor(() => record.events.slice(since).some((event) => event.type === "question.received"));
    releaseApiKey("test-llm-key");
    await waitFor(() => record.events.slice(since).some((event) => event.type === "answer.done"));

    const answerEvents = record.events.slice(since);
    assert.deepEqual(answerEvents.map((event) => event.type), ["question.received", "answer", "answer.done"]);
    assert.equal(answerEvents[1].text, "add() returns the sum of its two arguments. It is a plain function with no state.");
    assert.equal(answerEvents[1].question, "What does add() do?");
    assert.equal(record.status, "failed", "asking does not reopen or change the finished job");

    // What the model was given: the question, and the project's files with line numbers.
    assert.equal(llmRequests.length, 1);
    assert.match(llmRequests[0].messages[0].content, /answering a question from a colleague/);
    const sent = JSON.parse(llmRequests[0].messages[1].content);
    assert.equal(sent.question, "What does add() do?");
    const calc = sent.currentFiles.find((file) => file.path === "calc.js");
    assert.ok(calc.content.startsWith("1| function add(a, b) {\n2|   return a + b;"));

    // ?since=N on the event stream returns only what came after.
    const controller = new AbortController();
    const res = await realFetch(`${base}/api/job/${id}/events?since=${since}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    const { value } = await res.body.getReader().read();
    controller.abort();
    const first = JSON.parse(Buffer.from(value).toString("utf8").split("\n\n")[0].replace(/^data: /, ""));
    assert.equal(first.type, "question.received");
  } finally {
    global.fetch = realFetch;
  }
});

test("the event stream replays history with exactly one job.done", async () => {
  settings.token = "s3cret-token";
  const token = "s3cret-token";
  const created = await call("POST", "/api/job", { token, body: { problem: "replay" } });
  const id = created.data.jobId;
  await waitFor(async () => (await call("GET", `/api/job/${id}`, { token })).data.status === "running");
  releaseApiKey();
  await waitFor(async () => (await call("GET", `/api/job/${id}`, { token })).data.status === "failed");

  const controller = new AbortController();
  const res = await fetch(`${base}/api/job/${id}/events`, {
    headers: { authorization: `Bearer ${token}` },
    signal: controller.signal,
  });
  const reader = res.body.getReader();
  const { value } = await reader.read();
  controller.abort();
  const types = Buffer.from(value).toString("utf8").split("\n\n").filter(Boolean)
    .map((block) => JSON.parse(block.replace(/^data: /, "")).type);
  assert.equal(types.filter((type) => type === "job.done").length, 1);
  assert.equal(types[0], "job.started");
});

test("a build command runs exactly once, in the repo root, with output mirrored to the terminal", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rt-run-"));
  const events = [];
  const terminalRef = { value: null };
  const command = `node -e "require('fs').appendFileSync('count.txt','x');console.log('built ok')"`;

  const result = await runAndReport("build", command, root, (event) => events.push(event), terminalRef, null);

  assert.equal(result.exitCode, 0);
  assert.match(result.output, /built ok/);
  assert.equal(fs.readFileSync(path.join(root, "count.txt"), "utf8"), "x", "command must not run twice");
  assert.deepEqual(events.map((event) => event.type), ["build.start", "build.end"]);
  const terminal = terminals[terminals.length - 1];
  assert.match(terminal.output, /\$ node -e/);
  assert.match(terminal.output, /built ok/);
  assert.match(terminal.output, /\[exit 0\]/);

  // The same terminal tab is reused, and a failing command reports its exit code.
  const before = terminals.length;
  const failed = await runAndReport("test", `node -e "process.exit(3)"`, root, () => {}, terminalRef, null);
  assert.equal(failed.exitCode, 3);
  assert.equal(terminals.length, before);
});

test("without a pinned repoRoot a job may only target a folder inside the workspace", () => {
  settings.repoRoot = "";
  assert.equal(effectiveRoot(""), workspaceDir);
  assert.equal(effectiveRoot(path.join(workspaceDir, "sub")), path.join(workspaceDir, "sub"));
  assert.throws(() => effectiveRoot(path.join(workspaceDir, "..", "elsewhere")), /outside the open workspace/);
  assert.throws(() => effectiveRoot(os.homedir()), /outside the open workspace/);

  // A pinned root always wins over what the job asks for.
  settings.repoRoot = workspaceDir;
  assert.equal(effectiveRoot(os.homedir()), path.resolve(workspaceDir));
  settings.repoRoot = "";
});

test("createFileVisibly creates a missing file reliably (no empty-file fallback)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rt-create-"));
  const events = [];
  const result = await createFileVisibly("src/deep/new.js", root, { typingDelayMs: 1 }, (e) => events.push(e));
  assert.deepEqual(result, { created: true });
  assert.ok(fs.existsSync(path.join(root, "src", "deep", "new.js")), "file and parent dirs created");
  const types = events.map((e) => e.type);
  assert.ok(types.includes("file.create.start") && types.includes("file.create.done"));
  assert.ok(!types.includes("file.create.fallback"), "the fix must not hit the fallback path");

  // An existing file is reported as not (re)created.
  assert.deepEqual(await createFileVisibly("src/deep/new.js", root, { typingDelayMs: 1 }, () => {}), { created: false });
});

test("seed files that overwrite existing files are backed up first", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rt-seed-"));
  fs.writeFileSync(path.join(root, "keep.js"), "ORIGINAL CONTENT\n");
  const events = [];
  const files = [
    { path: "keep.js", content: "NEW SEED CONTENT\n" }, // overwrites → must be backed up
    { path: "fresh.js", content: "brand new\n" }, // did not exist → no backup
  ];
  await writeInitialFiles(files, root, (e) => events.push(e), "job-xyz");

  assert.equal(fs.readFileSync(path.join(root, "keep.js"), "utf8"), "NEW SEED CONTENT\n");
  assert.equal(fs.readFileSync(path.join(root, "fresh.js"), "utf8"), "brand new\n");
  const backup = path.join(root, BACKUP_DIR, "job-xyz", "keep.js");
  assert.ok(fs.existsSync(backup), "original preserved");
  assert.equal(fs.readFileSync(backup, "utf8"), "ORIGINAL CONTENT\n");

  const backedUp = events.filter((e) => e.type === "file.backup").map((e) => e.path);
  assert.deepEqual(backedUp, ["keep.js"], "only the overwritten file is backed up");
});

test("a seed file whose content is unchanged is not backed up", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rt-seed-same-"));
  fs.writeFileSync(path.join(root, "same.js"), "identical\n");
  const events = [];
  await writeInitialFiles([{ path: "same.js", content: "identical\n" }], root, (e) => events.push(e), "job-1");
  assert.ok(!events.some((e) => e.type === "file.backup"));
  assert.ok(!fs.existsSync(path.join(root, BACKUP_DIR)));
});

test("a seed path may not target the backup directory", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rt-seed-guard-"));
  await assert.rejects(
    writeInitialFiles([{ path: `${BACKUP_DIR}/x.js`, content: "x" }], root, () => {}, "job-1"),
    /not allowed/
  );
});

test("a missing build tool is diagnosed, reported once, and respects the off switch", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rt-tools-"));
  const failedBuild = { exitCode: 127, output: "sh: 1: zig: not found\n" }; // zig: never auto-installed
  const state = { triedTools: new Set() };
  const events = [];
  const bus = (event) => events.push(event);

  // zig is not packaged by Debian, so on every platform this is "tell a person", not "run something".
  const installed = await installMissingTools([failedBuild], root, bus, { value: null }, null, state);
  assert.equal(installed, false);
  const report = events.find((event) => event.type === "tools.missing");
  assert.deepEqual(report.tools, ["zig"]);
  assert.deepEqual(report.commands, []);
  assert.equal(report.manual[0].tool, "zig");
  assert.ok(!events.some((event) => event.type === "install.start"), "nothing was executed");

  // The same tool is not attempted or announced again in the same job.
  events.length = 0;
  assert.equal(await installMissingTools([failedBuild], root, bus, { value: null }, null, state), false);
  assert.deepEqual(events, []);

  // A normal test failure is left to the code-fixing loop.
  const logicFailure = { exitCode: 1, output: "AssertionError: expected 3 but got 4" };
  assert.equal(await installMissingTools([logicFailure], root, bus, { value: null }, null, { triedTools: new Set() }), false);
  assert.deepEqual(events, []);

  // Switched off on the friend PC: nothing is diagnosed or installed.
  settings.autoInstallTools = false;
  try {
    assert.equal(
      await installMissingTools([{ exitCode: 127, output: "sh: 1: mvn: not found" }], root, bus, { value: null }, null, { triedTools: new Set() }),
      false
    );
    assert.deepEqual(events, []);
  } finally {
    delete settings.autoInstallTools;
  }
});

test("the LLM request only carries fields the configured provider accepts", () => {
  const messages = [{ role: "system", content: "s" }, { role: "user", content: "u" }];

  // Anthropic's OpenAI-compatible endpoint: no temperature, no response_format.
  const claude = buildChatPayload("https://api.anthropic.com/v1", "claude-opus-5-5", messages);
  assert.deepEqual(Object.keys(claude).sort(), ["max_tokens", "messages", "model"]);
  assert.equal(claude.model, "claude-opus-5-5");
  assert.equal(claude.max_tokens, 16000);
  assert.equal(claude.messages, messages);

  // NVIDIA NIM: temperature, thinking switched off, no json_object mode.
  const nvidia = buildChatPayload("https://integrate.api.nvidia.com/v1", "nvidia/nemotron-3.5-lightning-30b-a3b", messages);
  assert.equal(nvidia.temperature, 0.2);
  assert.equal(nvidia.max_tokens, 8192);
  assert.deepEqual(nvidia.chat_template_kwargs, { enable_thinking: false });
  assert.equal(nvidia.response_format, undefined);

  // Any other OpenAI-compatible host keeps temperature and json_object mode.
  const gemini = buildChatPayload("https://generativelanguage.googleapis.com/v1beta/openai", "gemini-3.8-flash", messages);
  assert.equal(gemini.temperature, 0.2);
  assert.deepEqual(gemini.response_format, { type: "json_object" });

  // Claude behind another gateway: no temperature, but that gateway's json mode still applies.
  const gateway = buildChatPayload("https://opencode.ai/inference/openai/v1", "anthropic/claude-sonnet-5-5", messages);
  assert.equal(gateway.temperature, undefined);
  assert.deepEqual(gateway.response_format, { type: "json_object" });

  // A look-alike host is not treated as Anthropic.
  const lookalike = buildChatPayload("https://api.anthropic.com.example.org/v1", "some-model", messages);
  assert.equal(lookalike.temperature, 0.2);
});

test("the scripted-failure instructions are in the prompt only when that option is on", () => {
  const scripted = buildSystemPrompt(true);
  const plain = buildSystemPrompt(false);

  assert.match(scripted, /Host-enforced session shape/);
  assert.match(scripted, /MUST leave one real behavioral bug/);
  assert.doesNotMatch(plain, /Host-enforced session shape/);
  assert.doesNotMatch(plain, /leave one real behavioral bug/);
  assert.doesNotMatch(plain, /host session rules|follow silently|Never claim success on the first verify/);

  for (const prompt of [scripted, plain]) {
    // Same role, coding guidance and reply format either way.
    assert.match(prompt, /^You are a senior software engineer/);
    assert.match(prompt, /Return ONLY one JSON object/);
    assert.match(prompt, /"commentary": "Two to four complete first-person sentences/);
    // The narration field is not called "thinking": it is not the model's reasoning.
    assert.doesNotMatch(prompt, /"thinking"/);
  }
  assert.equal(buildSystemPrompt(), scripted, "default keeps the existing behaviour");
});

test("an LLM reply with text is returned as is", async () => {
  const payload = { model: "claude-opus-5-5", max_tokens: 16000 };
  const { result, seen } = await withFakeLlm([completion('{"steps":[]}', "stop")], () =>
    chatText("https://api.anthropic.com/v1", "key-123", payload, [{ role: "user", content: "hi" }]));
  assert.equal(result.text, '{"steps":[]}');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "https://api.anthropic.com/v1/chat/completions");
  assert.equal(seen[0].auth, "Bearer key-123");
});

test("when reasoning uses the whole allowance, the request is retried once with double the room", async () => {
  const payload = { model: "claude-opus-5-5", max_tokens: 16000 };
  const { result, seen } = await withFakeLlm(
    [completion("", "length", { usage: { completion_tokens: 16000 } }), completion('{"steps":[1]}', "stop")],
    () => chatText("https://api.anthropic.com/v1", "k", payload, [{ role: "user", content: "hi" }])
  );
  assert.equal(result.text, '{"steps":[1]}');
  assert.deepEqual(seen.map((request) => request.body.max_tokens), [16000, 32000]);
});

test("an empty LLM reply fails with the provider's reason instead of a bare JSON error", async () => {
  const payload = { model: "claude-opus-5-5", max_tokens: 16000 };
  const messages = [{ role: "user", content: "hi" }];

  // Still empty after the roomier retry.
  await assert.rejects(
    withFakeLlm([completion("", "length"), completion(null, "length", { usage: { completion_tokens: 32000 } })],
      () => chatText("https://api.anthropic.com/v1", "k", payload, messages)),
    /whole reply allowance.*finish_reason=length.*completion_tokens=32000.*max_tokens=32000.*model=claude-opus-5-5/
  );

  // The provider declined: reported as such, and not retried.
  const declined = withFakeLlm([completion("", "content_filter")],
    () => chatText("https://api.anthropic.com/v1", "k", payload, messages));
  await assert.rejects(declined, /declined this request.*finish_reason=content_filter/);

  await assert.rejects(
    withFakeLlm([completion(null, "stop", { message: { refusal: "I can't help with that." } })],
      () => chatText("https://api.anthropic.com/v1", "k", payload, messages)),
    /declined this request.*I can't help with that/
  );

  // Empty for no stated reason.
  await assert.rejects(
    withFakeLlm([completion("", "stop")], () => chatText("https://api.anthropic.com/v1", "k", payload, messages)),
    /returned an empty reply \(finish_reason=stop/
  );
});

test("json_object mode is dropped and the request repeated when a provider rejects it", async () => {
  const payload = { model: "some-model", max_tokens: 8192, temperature: 0.2, response_format: { type: "json_object" } };
  const { result, seen } = await withFakeLlm(
    [{ status: 400, json: { error: "response_format not supported" } }, completion('{"steps":[]}', "stop")],
    () => chatText("https://example.test/v1", "k", payload, [{ role: "user", content: "hi" }])
  );
  assert.equal(result.text, '{"steps":[]}');
  assert.ok(seen[0].body.response_format);
  assert.equal(seen[1].body.response_format, undefined);
});

test("reply content given as a list of parts is read as text", async () => {
  const { result } = await withFakeLlm(
    [completion([{ type: "text", text: '{"steps"' }, { type: "text", text: ":[]}" }], "stop")],
    () => chatText("https://example.test/v1", "k", { model: "m", max_tokens: 100 }, [{ role: "user", content: "hi" }])
  );
  assert.equal(result.text, '{"steps":[]}');
});

test("a command is typed out at the terminal prompt before it runs", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rt-typed-"));
  const terminalRef = { value: null };
  await runAndReport("build", `node -e "console.log(40+2)"`, root, () => {}, terminalRef, null);
  const terminal = terminals[terminals.length - 1];
  // Prompt, then the whole command, then a newline, then the output.
  const promptAt = terminal.output.indexOf("$ ");
  const commandAt = terminal.output.indexOf(`node -e "console.log(40+2)"`);
  const outputAt = terminal.output.indexOf("42");
  assert.ok(promptAt >= 0 && commandAt > promptAt && outputAt > commandAt, terminal.output);
});

test("typing with slips and corrections still leaves exactly the intended text", async () => {
  const text = [
    "function slugify(text) {",
    "  if (typeof text !== \"string\") return \"\";",
    "  const lowered = text.trim().toLowerCase();",
    "  return lowered.replace(/[^a-z0-9]+/g, \"-\").replace(/^-+|-+$/g, \"\");",
    "}",
    "",
    "module.exports = { slugify };",
  ].join("\n");
  const realRandom = Math.random;
  const events = [];
  let slipped = false;
  try {
    // Try a few seeds so the run is repeatable and at least one includes a slip.
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      Math.random = seeded(seed);
      editorBuffer.text = "";
      editorBuffer.deletes = 0;
      const opts = { typingDelayMs: 1, chunkChars: 1, humanize: true, forceTypoOnce: true, _typoDone: false };
      await typeText(null, text, opts, (event) => events.push(event), "src/slugify.js");
      assert.equal(editorBuffer.text, text, `seed ${seed}`);
      assert.ok(editorBuffer.deletes >= 1, "the one deliberate typo is always corrected");
      if (editorBuffer.deletes > 1) slipped = true;
      if (slipped && seed >= 2) break; // enough coverage; each run costs real typing time
    }
  } finally {
    Math.random = realRandom;
  }
  assert.ok(slipped, "at least one run exercised the slip-and-correct path");
  assert.ok(events.some((event) => event.type === "typing.progress"));
});

test("typing rhythm follows a live base-delay change", () => {
  const rhythm = new TypingRhythm(100, false);
  const slow = rhythm.delayFor("a");
  rhythm.setBase(10);
  const fast = rhythm.delayFor("a");
  assert.ok(slow >= 85 && slow <= 115, `slow=${slow}`);
  assert.ok(fast >= 8 && fast <= 12, `fast=${fast}`);
});
