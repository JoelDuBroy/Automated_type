#!/usr/bin/env node
/*
 * Local protocol test double.
 * Mimics the friend's VS Code extension so sender.js can be verified without
 * a second machine, VS Code, or an API key.
 *
 * Demo arc:
 *   1) typo while typing → catch and rewrite that character
 *   2) run/test stage fails once → undo and rewrite
 *   3) build + tests succeed
 *
 *   node mock-server.js
 *   node sender.js --server http://127.0.0.1:8788 --token test-token --job ./example-job.json
 *   Ctrl+C on the sender pauses; Ctrl+C again resumes; Ctrl+Break cancels.
 */

const http = require("http");

const PORT = Number(process.env.PORT || 8788);
const TOKEN = process.env.TOKEN || "test-token";
const jobs = new Map();
const subscribers = new Map();
const cancelled = new Set();
const paused = new Set();

function publish(jobId, event) {
  const record = jobs.get(jobId);
  if (!record) return;
  const payload = Object.assign({ at: new Date().toISOString() }, event);
  record.events.push(payload);
  if (event.type === "job.done") record.status = event.status;
  const line = `data: ${JSON.stringify(payload)}\n\n`;
  const set = subscribers.get(jobId);
  if (set) for (const res of set) res.write(line);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitIfPaused(jobId) {
  while (paused.has(jobId) && !cancelled.has(jobId)) {
    await sleep(80);
  }
}

async function checkpoint(jobId, ms) {
  await waitIfPaused(jobId);
  if (cancelled.has(jobId)) return false;
  if (ms) await sleep(ms);
  await waitIfPaused(jobId);
  return !cancelled.has(jobId);
}

async function script(jobId, body) {
  const push = (event) => publish(jobId, event);

  push({ type: "job.started", jobId, root: body.repo || "/home/friend/Applications" });
  push({ type: "human.input.ready", platform: "linux", backend: "linux" });
  if (!(await checkpoint(jobId, 40))) {
    push({ type: "job.done", status: "failed", summary: "Cancelled by request." });
    return;
  }

  const setupCmd = body.setup || "npm install";
  push({ type: "setup.start", command: setupCmd });
  if (!(await checkpoint(jobId, 25))) {
    push({ type: "job.done", status: "failed", summary: "Cancelled by request." });
    return;
  }
  push({ type: "setup.end", command: setupCmd, exitCode: 0, output: "added 0 packages" });

  // --- Round 1: type with a typo, then hit a run-stage failure ---
  push({ type: "round.start", round: 1, maxRounds: 5 });
  push({
    type: "plan",
    round: 1,
    thinking: "I'll wire a first-cut add() with the existing export, then verify.",
    steps: 2,
    done: false,
  });
  if (!(await checkpoint(jobId, 30))) {
    push({ type: "job.done", status: "failed", summary: "Cancelled by request." });
    return;
  }

  push({ type: "mouse.decision", reason: "keep existing export style", waitMs: 238 });
  push({ type: "mouse.move", area: "editor", reason: "keep existing export style", path: "src/calc.js" });
  push({ type: "mouse.click", area: "editor" });
  push({ type: "mouse.scroll", path: "src/calc.js", clicks: 2, delta: 6 });
  push({ type: "file.open", path: "src/calc.js", reason: "keep existing export style" });
  push({ type: "typing.delete", path: "src/calc.js", lines: 2 });
  push({ type: "typing.section", path: "src/calc.js", phase: "frame", depth: 0, label: "", lines: 6, part: 1, of: 2 });
  push({ type: "typing.progress", path: "src/calc.js", chars: 12 });
  push({ type: "typing.section", path: "src/calc.js", phase: "body", depth: 1, label: "function add(a, b)", lines: 3, part: 2, of: 2 });
  push({ type: "typing.typo", path: "src/calc.js", wrong: "x", correct: "d" });
  if (!(await checkpoint(jobId, 40))) {
    push({ type: "job.done", status: "failed", summary: "Cancelled by request." });
    return;
  }
  push({ type: "typing.typo.fixed", path: "src/calc.js", correct: "d" });
  push({ type: "typing.progress", path: "src/calc.js", chars: 24 });
  push({ type: "save", path: "src/calc.js" });
  if (!(await checkpoint(jobId, 20))) {
    push({ type: "job.done", status: "failed", summary: "Cancelled by request." });
    return;
  }

  push({ type: "file.open", path: "test/calc.test.js", reason: "add coverage for 1+2 and negatives" });
  push({ type: "typing.progress", path: "test/calc.test.js", chars: 40 });
  push({ type: "save", path: "test/calc.test.js" });

  push({ type: "mouse.move", area: "terminal", reason: "run build" });
  push({ type: "mouse.click", area: "terminal" });
  push({ type: "build.start", command: body.build || "npm run build" });
  if (!(await checkpoint(jobId, 20))) {
    push({ type: "job.done", status: "failed", summary: "Cancelled by request." });
    return;
  }
  push({
    type: "build.end",
    command: body.build || "npm run build",
    exitCode: 0,
    output: "> demo@1.0.0 build\n> node -e \"require('./src/calc')\"",
  });
  push({ type: "test.start", command: body.test || "npm test" });
  if (!(await checkpoint(jobId, 20))) {
    push({ type: "job.done", status: "failed", summary: "Cancelled by request." });
    return;
  }
  push({
    type: "test.end",
    command: body.test || "npm test",
    exitCode: 1,
    output: "AssertionError: expected 3 but got undefined\n  at test/calc.test.js:4:5",
  });
  push({ type: "round.failed", round: 1, feedback: "round 1: test failed — export/return miss" });
  if (!(await checkpoint(jobId, 30))) {
    push({ type: "job.done", status: "failed", summary: "Cancelled by request." });
    return;
  }

  // --- Round 2: rewrite and succeed ---
  push({ type: "round.start", round: 2, maxRounds: 5 });
  push({
    type: "plan",
    round: 2,
    thinking: "Export name did not match what the test expected. I'll undo and land the correct add().",
    steps: 1,
    done: true,
  });
  push({ type: "mouse.move", area: "editor", reason: "rewrite after run miss", path: "src/calc.js" });
  push({ type: "mouse.click", area: "editor" });
  push({ type: "file.open", path: "src/calc.js", reason: "rewrite after run miss" });
  push({ type: "typing.undo", path: "src/calc.js", count: 1 });
  push({ type: "typing.delete", path: "src/calc.js", lines: 3 });
  push({ type: "typing.progress", path: "src/calc.js", chars: 48 });
  push({ type: "save", path: "src/calc.js" });
  if (!(await checkpoint(jobId, 20))) {
    push({ type: "job.done", status: "failed", summary: "Cancelled by request." });
    return;
  }

  push({ type: "mouse.move", area: "terminal", reason: "run build" });
  push({ type: "mouse.click", area: "terminal" });
  push({ type: "build.start", command: body.build || "npm run build" });
  if (!(await checkpoint(jobId, 15))) {
    push({ type: "job.done", status: "failed", summary: "Cancelled by request." });
    return;
  }
  push({
    type: "build.end",
    command: body.build || "npm run build",
    exitCode: 0,
    output: "> demo@1.0.0 build\n> node -e \"require('./src/calc')\"",
  });
  push({ type: "test.start", command: body.test || "npm test" });
  if (!(await checkpoint(jobId, 15))) {
    push({ type: "job.done", status: "failed", summary: "Cancelled by request." });
    return;
  }
  push({
    type: "test.end",
    command: body.test || "npm test",
    exitCode: 0,
    output: "2 tests passed",
  });

  push({
    type: "job.done",
    status: "success",
    round: 2,
    summary: "Problem solved; build and tests pass after typo catch and one run-stage rewrite.",
  });
}

function json(res, code, value) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (url.pathname === "/health") return json(res, 200, { ok: true, mock: true });

  if ((req.headers.authorization || "") !== `Bearer ${TOKEN}`) {
    return json(res, 401, { error: "invalid bearer token" });
  }

  if (url.pathname === "/api/job" && req.method === "POST") {
    const body = JSON.parse(await readBody(req));
    if (!body.problem) return json(res, 400, { error: "problem is required" });
    const jobId = `mock-${Date.now()}`;
    jobs.set(jobId, { status: "queued", events: [], problem: body.problem });
    json(res, 202, { jobId, status: "queued" });
    script(jobId, body).catch((err) => {
      publish(jobId, { type: "error", message: String(err) });
      publish(jobId, { type: "job.done", status: "failed", summary: String(err) });
    });
    return;
  }

  const problemMatch = url.pathname.match(/^\/api\/job\/([^/]+)\/problem$/);
  if (problemMatch && req.method === "POST") {
    const jobId = problemMatch[1];
    const record = jobs.get(jobId);
    if (!record) return json(res, 404, { error: "unknown job" });
    const patch = JSON.parse(await readBody(req));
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

  const steerMatch = url.pathname.match(/^\/api\/job\/([^/]+)\/steer$/);
  if (steerMatch && req.method === "POST") {
    const jobId = steerMatch[1];
    const record = jobs.get(jobId);
    if (!record) return json(res, 404, { error: "unknown job" });
    const patch = JSON.parse(await readBody(req));
    const problem = typeof patch.problem === "string" ? patch.problem.trim() : "";
    const prompt = typeof patch.prompt === "string" ? patch.prompt.trim() : "";
    if (!problem && !prompt) return json(res, 400, { error: "problem or prompt is required" });
    if (problem) {
      record.problem = problem;
      publish(jobId, {
        type: "problem.updated",
        preview: record.problem.slice(0, 180),
        chars: record.problem.length,
      });
    }
    paused.delete(jobId);
    publish(jobId, {
      type: "prompt.steering",
      prompt,
      preview: (prompt || record.problem || "").slice(0, 180),
      immediate: true,
    });
    publish(jobId, {
      type: "prompt.applied",
      prompt,
      preview: (prompt || record.problem || "").slice(0, 180),
    });
    return json(res, 202, { jobId, status: "steering", interrupted: true });
  }

  // A question about the project, mirroring the extension: accepted during and after a job.
  const askMatch = url.pathname.match(/^\/api\/job\/([^/]+)\/ask$/);
  if (askMatch && req.method === "POST") {
    const jobId = askMatch[1];
    const record = jobs.get(jobId);
    if (!record) return json(res, 404, { error: "unknown job" });
    const body = JSON.parse(await readBody(req));
    const question = typeof body.question === "string" ? body.question.trim() : "";
    if (!question) return json(res, 400, { error: "question is required" });
    json(res, 202, { jobId, status: "answering", events: record.events.length });
    (async () => {
      publish(jobId, { type: "question.received", question });
      await sleep(300);
      publish(jobId, {
        type: "answer",
        question,
        text: "add() takes two numbers and returns their sum; I kept it a plain function with no state so the tests can call it directly. It does not coerce strings, on purpose: silently turning \"2\" into 2 hides caller bugs.",
        highlights: 1,
      });
      await sleep(300);
      publish(jobId, {
        type: "answer.highlight",
        path: "src/calc.js",
        startLine: 3,
        endLine: 5,
        note: "This is the whole function: the guard on the first line is what rejects non-numbers.",
        source: "answer",
      });
      await sleep(300);
      publish(jobId, { type: "answer.done", question });
    })();
    return;
  }

  // Live speed control, mirroring the extension: clamp, remember, announce.
  const optionsMatch = url.pathname.match(/^\/api\/job\/([^/]+)\/options$/);
  if (optionsMatch && req.method === "POST") {
    const jobId = optionsMatch[1];
    const record = jobs.get(jobId);
    if (!record) return json(res, 404, { error: "unknown job" });
    const patch = JSON.parse(await readBody(req));
    const clamp = (value, min, max) => {
      const n = Number(value);
      return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : null;
    };
    const applied = {};
    if (patch.typingDelayMs !== undefined && clamp(patch.typingDelayMs, 1, 2000) !== null) {
      applied.typingDelayMs = clamp(patch.typingDelayMs, 1, 2000);
    }
    if (patch.chunkChars !== undefined && clamp(patch.chunkChars, 1, 500) !== null) {
      applied.chunkChars = clamp(patch.chunkChars, 1, 500);
    }
    if (!Object.keys(applied).length) {
      return json(res, 400, { error: "typingDelayMs (1-2000) or chunkChars (1-500) is required" });
    }
    record.options = Object.assign({ typingDelayMs: 96, chunkChars: 1 }, record.options, applied);
    publish(jobId, Object.assign({ type: "options.updated" }, record.options));
    return json(res, 200, { jobId, status: "options-updated", options: record.options });
  }

  const pauseMatch = url.pathname.match(/^\/api\/job\/([^/]+)\/pause$/);
  if (pauseMatch && req.method === "POST") {
    const jobId = pauseMatch[1];
    if (!jobs.has(jobId)) return json(res, 404, { error: "unknown job" });
    paused.add(jobId);
    publish(jobId, { type: "job.paused" });
    return json(res, 202, { jobId, status: "paused" });
  }

  const resumeMatch = url.pathname.match(/^\/api\/job\/([^/]+)\/resume$/);
  if (resumeMatch && req.method === "POST") {
    const jobId = resumeMatch[1];
    if (!jobs.has(jobId)) return json(res, 404, { error: "unknown job" });
    paused.delete(jobId);
    publish(jobId, { type: "job.resumed" });
    return json(res, 202, { jobId, status: "running" });
  }

  const cancelMatch = url.pathname.match(/^\/api\/job\/([^/]+)\/cancel$/);
  if (cancelMatch && req.method === "POST") {
    const jobId = cancelMatch[1];
    if (!jobs.has(jobId)) return json(res, 404, { error: "unknown job" });
    cancelled.add(jobId);
    paused.delete(jobId);
    publish(jobId, { type: "job.cancel.requested" });
    return json(res, 202, { jobId, status: "cancelling" });
  }

  const match = url.pathname.match(/^\/api\/job\/([^/]+)\/events$/);
  if (match && req.method === "GET") {
    const record = jobs.get(match[1]);
    if (!record) return json(res, 404, { error: "unknown job" });
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    const since = Math.max(0, Math.floor(Number(url.searchParams.get("since")) || 0));
    for (const e of record.events.slice(since)) res.write(`data: ${JSON.stringify(e)}\n\n`);
    const set = subscribers.get(match[1]) || new Set();
    set.add(res);
    subscribers.set(match[1], set);
    req.on("close", () => set.delete(res));
    return;
  }

  json(res, 404, { error: "not found" });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`mock remote-typist listening on http://127.0.0.1:${PORT} (token=${TOKEN})`);
});
