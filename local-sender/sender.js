#!/usr/bin/env node
/*
 * Remote Typist — local sender (your computer)
 *
 * Sends ONLY the problem + context to the friend's machine, then prints a
 * first-person senior narration of the live event stream from VS Code there.
 *
 * Node.js 18+ required (built-in fetch).
 * Press Ctrl+C to pause; press Ctrl+C again to resume from that point.
 * Press Ctrl+Break (Windows) to cancel the job entirely.
 *
 * Usage:
 *   node sender.js --server http://127.0.0.1:8787 --token SECRET --job ./example-job.json
 *
 *   or build a job from files:
 *   node sender.js --server http://127.0.0.1:8787 --token SECRET \
 *     --problem ./problem.md --context ./src --test "npm test" --build "npm run build"
 */

const fs = require("fs");
const path = require("path");
const { narratePair, narrateFromEvent } = require("./narration");

function parseArgs(argv) {
  const out = { context: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      out[key] = true;
      continue;
    }
    if (key === "context") out.context.push(next);
    else out[key] = next;
    i++;
  }
  return out;
}

// Context sent with --context: source, manifests and docs for the common languages.
const CONTEXT_IGNORE_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "coverage", "target", "bin", "obj", "out",
  ".gradle", ".idea", ".vscode", "venv", ".venv", "__pycache__", "vendor",
]);
const CONTEXT_FILE_RE = new RegExp(
  "(^(Makefile|GNUmakefile|Dockerfile|Gemfile|Rakefile|go\\.mod)$)|\\.(" + [
    "js", "cjs", "mjs", "jsx", "ts", "mts", "cts", "tsx", "vue", "svelte", "html", "css", "scss", "json",
    "java", "kt", "kts", "scala", "groovy", "gradle",
    "cs", "fs", "vb", "csproj", "fsproj", "vbproj", "sln", "props", "targets",
    "c", "h", "cc", "cpp", "cxx", "hpp", "hh", "hxx", "cmake",
    "py", "go", "rs", "swift", "dart", "php", "rb", "ex", "exs", "hs", "lua", "zig",
    "sh", "ps1", "sql", "proto", "xml", "yml", "yaml", "toml", "ini", "properties", "md", "txt",
  ].join("|") + ")$",
  "i"
);
const CONTEXT_SKIP_FILES = new Set([
  "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "composer.lock", "packages.lock.json",
]);

function walk(dir, base, files) {
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) {
      if (CONTEXT_IGNORE_DIRS.has(name)) continue;
      walk(full, base, files);
    } else if (CONTEXT_FILE_RE.test(name) && !CONTEXT_SKIP_FILES.has(name)) {
      const content = fs.readFileSync(full, "utf8");
      files.push({ path: path.relative(base, full).split(path.sep).join("/"), content });
    }
  }
}

function buildJob(args) {
  if (args.job) {
    return JSON.parse(fs.readFileSync(path.resolve(args.job), "utf8"));
  }
  if (!args.problem) {
    throw new Error("Provide --job <file.json> or --problem <file.md>");
  }
  const problem = fs.readFileSync(path.resolve(args.problem), "utf8");
  const files = [];
  const bases = args.context.length ? args.context : [path.dirname(path.resolve(args.problem))];
  for (const dir of bases) {
    const abs = path.resolve(dir);
    walk(abs, abs, files);
  }
  const job = {
    problem,
    files,
    build: args.build || "",
    test: args.test || "",
    repo: args.repo || "",
    options: {},
  };
  if (args.model) job.options.model = args.model;
  if (args.rounds) job.options.maxRounds = Number(args.rounds);
  if (args.delay) job.options.typingDelayMs = Number(args.delay);
  if (args.humanize === "false") job.options.humanize = false;
  return job;
}

const COLORS = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  cyan: "\x1b[36m",
  bold: "\x1b[1m",
};

function color(type) {
  if (type === "narrate") return COLORS.bold + COLORS.cyan;
  if (type.includes("done") || type.includes("success") || type.includes("typo.fixed")) return COLORS.green;
  if (type.includes("error") || type.includes("failed") || type === "typing.typo") return COLORS.red;
  if (type.includes("typing") || type.includes("save") || type.includes("mouse")) return COLORS.cyan;
  if (type.includes("start") || type.includes("plan")) return COLORS.yellow;
  return COLORS.dim;
}

function printEvent(event) {
  const time = (event.at || "").slice(11, 19);
  if (event.type === "demo.notice") {
    console.log(`${COLORS.yellow}${time}  NOTICE  ${event.message}${COLORS.reset}`);
    return;
  }
  const pair = narratePair(event);
  const c = color(event.type || "");

  if (pair.en || pair.fr) {
    if (pair.en) console.log(`${c}${time}  EN  ${pair.en}${COLORS.reset}`);
    if (pair.fr) console.log(`${COLORS.dim}${time}  FR  ${pair.fr}${COLORS.reset}`);
  } else {
    console.log(`${COLORS.dim}${time}  ${event.type}${COLORS.reset}`);
  }

  if ((event.type === "build.end" || event.type === "test.end") && event.output) {
    console.log(`${COLORS.dim}${event.output.split("\n").slice(-12).map((l) => "      " + l).join("\n")}${COLORS.reset}`);
  }
  if (event.type === "job.done" && event.feedback) {
    console.log(`${COLORS.dim}${event.feedback.split("\n").slice(-20).map((l) => "      " + l).join("\n")}${COLORS.reset}`);
  }
}

async function postJobAction(server, token, jobId, action) {
  if (!jobId) return;
  const response = await fetch(`${server}/api/job/${jobId}/${action}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`${action} failed: ${response.status} ${body}`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const server = String(args.server || "http://127.0.0.1:8787").replace(/\/$/, "");
  const token = args.token || process.env.REMOTE_TYPIST_TOKEN;

  const job = buildJob(args);

  if (args["dry-run"] || args["print-job"]) {
    console.log(JSON.stringify(job, null, 2));
    console.log(`${COLORS.yellow}--dry-run: nothing was sent.${COLORS.reset}`);
    return;
  }

  if (!token) throw new Error("Provide --token SECRET or set REMOTE_TYPIST_TOKEN");

  console.log(`${COLORS.bold}${COLORS.yellow}AUTOMATED DEMO — an LLM agent is typing on the friend's PC. No human is at the keyboard.${COLORS.reset}`);
  console.log(`${COLORS.dim}  The typo and the first failed check are scripted demo steps, shown as typing.typo / round.failed.${COLORS.reset}`);
  console.log(`${COLORS.cyan}→ sending problem with ${job.files.length} context file(s) to ${server}${COLORS.reset}`);
  console.log(`${COLORS.dim}  Ctrl+C = pause / resume · Ctrl+Break = cancel job${COLORS.reset}`);

  const response = await fetch(`${server}/api/job`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(job),
  });
  const created = await response.json();
  if (!response.ok) throw new Error(`job rejected: ${JSON.stringify(created)}`);

  let jobId = created.jobId;
  let isPaused = false;
  let cancelling = false;
  let reader;

  const onSigInt = () => {
    if (!jobId || cancelling) return;
    const action = isPaused ? "resume" : "pause";
    // Optimistic local flip; server events confirm.
    isPaused = !isPaused;
    postJobAction(server, token, jobId, action).catch((err) => {
      console.error(`${COLORS.red}${action} failed: ${err.message}${COLORS.reset}`);
      // Revert optimistic flip: failed pause → still running; failed resume → still paused.
      isPaused = action === "resume";
    });
    console.log(
      isPaused
        ? `${COLORS.yellow}→ paused. Press Ctrl+C again to continue from here.${COLORS.reset}`
        : `${COLORS.green}→ resume requested.${COLORS.reset}`
    );
  };

  const onCancel = () => {
    if (!jobId) return;
    if (cancelling) {
      console.log(`${COLORS.yellow}Force exit.${COLORS.reset}`);
      process.exit(130);
    }
    cancelling = true;
    isPaused = false;
    postJobAction(server, token, jobId, "cancel").catch((err) => {
      console.error(`${COLORS.red}cancel failed: ${err.message}${COLORS.reset}`);
    });
    console.log(`${COLORS.yellow}→ cancel requested. Waiting for a safe stop…${COLORS.reset}`);
  };

  process.on("SIGINT", onSigInt);
  process.on("SIGBREAK", onCancel); // Windows Ctrl+Break
  process.on("SIGTERM", onCancel);

  const stream = await fetch(`${server}/api/job/${created.jobId}/events`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!stream.ok || !stream.body) throw new Error(`event stream failed: ${stream.status}`);

  reader = stream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finalStatus = null;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() || "";
      for (const block of blocks) {
        const line = block.split("\n").find((l) => l.startsWith("data: "));
        if (!line) continue;
        const event = JSON.parse(line.slice(6));
        if (event.type === "job.paused") isPaused = true;
        if (event.type === "job.resumed") isPaused = false;
        if (event.type === "job.cancel.requested") cancelling = true;
        printEvent(event);
        if (event.type === "job.done") finalStatus = event.status;
      }
      if (finalStatus) {
        await reader.cancel();
        break;
      }
    }
  } finally {
    process.removeListener("SIGINT", onSigInt);
    process.removeListener("SIGBREAK", onCancel);
    process.removeListener("SIGTERM", onCancel);
  }

  process.exit(finalStatus === "success" ? 0 : 1);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`${COLORS.red}failed: ${err.message}${COLORS.reset}`);
    process.exit(1);
  });
}

module.exports = { parseArgs, walk, buildJob, printEvent, narrateFromEvent, narratePair, main };
