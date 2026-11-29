#!/usr/bin/env node
/*
 * Chat bridge: send a problem/prompt from this machine and print
 * first-person EN/FR narration as the friend PC works.
 *
 * Start a new job:
 *   node chat-bridge.js --server http://127.0.0.1:8787 --token SECRET --problem "..."
 *   node chat-bridge.js --server http://127.0.0.1:8787 --token SECRET --problem-file ./p.md
 *
 * Steer a running job immediately:
 *   node chat-bridge.js --server http://127.0.0.1:8787 --token SECRET --job-id job-... --steer "..."
 *
 * Change typing speed on a running job (ms per key, characters per keystroke):
 *   node chat-bridge.js --server http://127.0.0.1:8787 --token SECRET --job-id job-... --delay 40 --chunk 2
 *
 * Optional: --job ./example-job.json  (files/build/test template; problem overridden)
 */

const fs = require("fs");
const path = require("path");
const { narratePair } = require("./narration");

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      out[key] = true;
    } else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

function printNarration(event) {
  const pair = narratePair(event);
  const time = (event.at || "").slice(11, 19);
  if (!pair.en && !pair.fr) return;
  if (pair.en) console.log(`${time}  EN  ${pair.en}`);
  if (pair.fr) console.log(`${time}  FR  ${pair.fr}`);
  if ((event.type === "build.end" || event.type === "test.end") && event.output) {
    console.log(event.output.split("\n").slice(-8).map((l) => "      " + l).join("\n"));
  }
}

async function streamEvents(server, token, jobId) {
  const stream = await fetch(`${server}/api/job/${jobId}/events`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!stream.ok || !stream.body) throw new Error(`event stream failed: ${stream.status}`);

  const reader = stream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finalStatus = null;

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
      printNarration(event);
      if (event.type === "job.done") {
        finalStatus = event.status;
        await reader.cancel();
        return finalStatus;
      }
    }
  }
  return finalStatus;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const server = String(args.server || process.env.REMOTE_TYPIST_SERVER || "http://127.0.0.1:8787").replace(/\/$/, "");
  const token = args.token || process.env.REMOTE_TYPIST_TOKEN;
  if (!token) throw new Error("Provide --token or REMOTE_TYPIST_TOKEN");

  let problem = args.problem || "";
  if (args["problem-file"]) {
    problem = fs.readFileSync(path.resolve(args["problem-file"]), "utf8");
  }
  if (!problem && !args.steer && !args["job-id"]) {
    throw new Error("Provide --problem, --problem-file, or --steer with --job-id");
  }

  // Change typing speed on a running job: --job-id job-... --delay 40 [--chunk 2]
  if (args["job-id"] && (args.delay || args.chunk)) {
    const jobId = args["job-id"];
    const patch = {};
    if (args.delay) patch.typingDelayMs = Number(args.delay);
    if (args.chunk) patch.chunkChars = Number(args.chunk);
    const res = await fetch(`${server}/api/job/${encodeURIComponent(jobId)}/options`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(patch),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`speed change failed: ${JSON.stringify(body)}`);
    console.log(`→ speed on ${jobId}: ${JSON.stringify(body.options || patch)}`);
    if (!args.steer && !problem) return;
  }

  if (args["job-id"] && (args.steer || problem)) {
    const jobId = args["job-id"];
    const prompt = args.steer || problem;
    console.log(`→ steering ${jobId} on ${server}`);
    const res = await fetch(`${server}/api/job/${jobId}/steer`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ problem: prompt, prompt }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`steer failed: ${JSON.stringify(body)}`);
    console.log(`jobId=${jobId}`);
    if (args.watch !== "false") {
      const status = await streamEvents(server, token, jobId);
      process.exit(status === "success" ? 0 : 1);
    }
    return;
  }

  const templatePath = path.resolve(args.job || path.join(__dirname, "example-job.json"));
  const job = JSON.parse(fs.readFileSync(templatePath, "utf8"));
  job.problem = problem;

  console.log(`→ starting job on ${server}`);
  const res = await fetch(`${server}/api/job`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(job),
  });
  const created = await res.json();
  if (!res.ok) throw new Error(`job rejected: ${JSON.stringify(created)}`);
  console.log(`jobId=${created.jobId}`);

  // Persist last job id for the next chat steer.
  try {
    fs.writeFileSync(path.join(__dirname, ".last-job-id"), created.jobId, "utf8");
  } catch (_) { /* ignore */ }

  const status = await streamEvents(server, token, created.jobId);
  process.exit(status === "success" ? 0 : 1);
}

main().catch((err) => {
  console.error(`failed: ${err.message}`);
  process.exit(1);
});
