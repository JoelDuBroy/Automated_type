#!/usr/bin/env node
/*
 * Check an LLM provider + key + model with the extension's real planning
 * request, from any PC, without VS Code or the friend machine.
 *
 * It sends the same system prompt and the same request fields the extension
 * would send, with one small sample task, and prints what came back: finish
 * reason, token usage, and whether the reply parses as a plan. Use it when a
 * job fails with an LLM error and you want to know why.
 *
 * The key is read from an environment variable and is never printed.
 *
 *   PowerShell:
 *     $env:REMOTE_TYPIST_LLM_KEY = "<your key>"
 *     node .\scripts\llm-check.js --base-url https://api.anthropic.com/v1 --model claude-opus-5-5
 *
 *   bash:
 *     REMOTE_TYPIST_LLM_KEY=<your key> node scripts/llm-check.js --base-url ... --model ...
 */

const path = require("path");
const Module = require("module");

// extension.js needs the `vscode` module only inside functions this script never calls.
const originalLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === "vscode") {
    return { workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }) } };
  }
  return originalLoad.call(this, request, ...rest);
};
const { buildChatPayload, chatOnce, extractJson, buildSystemPrompt } =
  require(path.join(__dirname, "..", "remote-extension", "extension.js"))._test;

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

async function main() {
  const baseUrl = String(arg("base-url", "https://api.anthropic.com/v1")).replace(/\/$/, "");
  const model = arg("model", "claude-opus-5-5");
  const apiKey = process.env.REMOTE_TYPIST_LLM_KEY || process.env.ANTHROPIC_API_KEY || "";
  if (!apiKey) {
    console.error("Set the key first, e.g. in PowerShell:  $env:REMOTE_TYPIST_LLM_KEY = \"<your key>\"");
    process.exit(2);
  }

  // The same shape of user message the extension sends at the start of a job.
  const userPayload = JSON.stringify({
    problem: "Create src/slugify.js exporting slugify(text): lowercase, trim, replace runs of non-alphanumerics with one hyphen, strip leading/trailing hyphens. Add test/slugify.test.js and a package.json with a test script.",
    repoTree: "(empty workspace — you will create the first files)",
    verification: { detectedToolchains: [], build: "", test: "" },
    currentFiles: [],
    previousRound: null,
    round: 1,
    maxRounds: 5,
    planningRules: [
      "Inspect repoTree and currentFiles before deciding edits.",
      "Prefer surgical patches over whole-file rewrites.",
      "Mention the files you surveyed in commentary.",
    ],
  });

  console.log(`endpoint      ${baseUrl}/chat/completions`);
  console.log(`model         ${model}`);

  /** Send the planning request once; scriptedFailure picks which system prompt the extension would use. */
  async function attempt(label, scriptedFailure) {
    const payload = buildChatPayload(baseUrl, model, [
      { role: "system", content: buildSystemPrompt(scriptedFailure) },
      { role: "user", content: userPayload },
    ]);
    console.log(`\n--- ${label}`);
    console.log(`fields sent   ${Object.keys(payload).filter((k) => k !== "messages").join(", ")}  (max_tokens ${payload.max_tokens})`);
    console.log("waiting for the reply (can take a minute or two)...");
    const started = Date.now();
    let reply;
    try {
      reply = await chatOnce(baseUrl, apiKey, payload);
    } catch (err) {
      console.log(`request failed after ${Math.round((Date.now() - started) / 1000)}s`);
      console.log(String(err && err.message ? err.message : err).slice(0, 1200));
      return "error";
    }
    console.log(`took          ${Math.round((Date.now() - started) / 1000)}s`);
    console.log(`finish_reason ${reply.finishReason || "(none)"}`);
    console.log(`usage         ${JSON.stringify(reply.usage)}`);
    if (reply.refusal) console.log(`refusal       ${reply.refusal.slice(0, 400)}`);
    console.log(`reply length  ${reply.text.length} characters`);
    if (reply.text) console.log(`reply start   ${reply.text.slice(0, 300).replace(/\s+/g, " ")}`);
    if (!reply.text) return reply.finishReason === "length" ? "length" : "declined";
    try {
      const plan = extractJson(reply.text);
      console.log(`plan          valid, ${Array.isArray(plan.steps) ? plan.steps.length : 0} step(s)`);
      return "ok";
    } catch (err) {
      console.log(`plan          not valid JSON: ${String(err.message).slice(0, 300)}`);
      return "not-json";
    }
  }

  // 1. The request exactly as a default job sends it (scripted first failure on).
  const standard = await attempt("default job (options.requireFailThenPass on)", true);
  if (standard === "ok") {
    console.log("\nRESULT        OK — this provider, key and model work with the default job settings.");
    return;
  }
  if (standard === "length") {
    console.log("\nRESULT        The reply allowance ran out before any answer. The extension retries once with double the room; a lighter model also helps.");
    process.exit(1);
  }
  if (standard !== "declined") {
    console.log("\nRESULT        The request did not produce a usable plan (see above).");
    process.exit(1);
  }

  // 2. Declined: is it the scripted-failure section, or something else in the request?
  console.log("\nThe provider declined the default request. Sending it once more without the scripted-failure instructions to see whether they are the reason...");
  const plain = await attempt("same job with options.requireFailThenPass off", false);
  if (plain === "ok") {
    console.log("\nRESULT        DECLINED BECAUSE OF THE SCRIPTED FAILURE. This provider refuses the instruction to plant a bug");
    console.log("              and keep that out of the commentary, and accepts the same job without it.");
    console.log("              With this provider, jobs must run with options.requireFailThenPass set to false.");
  } else if (plain === "declined") {
    console.log("\nRESULT        DECLINED EITHER WAY. The scripted-failure section is not the (only) reason; something else in the");
    console.log("              planning request is being refused by this provider.");
  } else {
    console.log("\nRESULT        Inconclusive: the second request neither succeeded nor was declined (see above).");
  }
  process.exit(1);
}

main().catch((err) => {
  console.error(String(err && err.stack ? err.stack : err));
  process.exit(1);
});
