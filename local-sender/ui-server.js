#!/usr/bin/env node
/*
 * Local control UI for Remote Typist.
 *
 *   node ui-server.js
 *   open http://127.0.0.1:8790
 *
 * Proxies job start / events / pause / resume / cancel / steer / speed to the
 * friend machine and enriches the SSE stream with EN + FR first-person narration.
 */

const http = require("http");
const fs = require("fs");
const path = require("path");
const { narratePair } = require("./narration");

const PORT = Number(process.env.UI_PORT || 8790);
const UI_DIR = path.join(__dirname, "ui");
const EXAMPLE_JOB = path.join(__dirname, "example-job.json");
const MAX_BODY_BYTES = 12 * 1024 * 1024;
// Only this page may drive the proxy: it forwards the bearer token to the friend PC.
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

function json(res, code, value) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function readJson(req) {
  const raw = await readBody(req);
  if (!raw) return {};
  return JSON.parse(raw);
}

/**
 * Reject requests that did not come from this UI. Another web page open in the
 * same browser could otherwise post to 127.0.0.1 and use the proxy.
 */
function rejectForeignRequest(req, res) {
  if (!ALLOWED_HOSTS.has(String(req.headers.host || "").toLowerCase())) {
    json(res, 403, { error: "unexpected Host header" });
    return true;
  }
  const origin = req.headers.origin;
  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    json(res, 403, { error: "cross-origin requests are not allowed" });
    return true;
  }
  if (req.method === "POST" && !/^application\/json\b/i.test(String(req.headers["content-type"] || ""))) {
    json(res, 415, { error: "content-type must be application/json" });
    return true;
  }
  return false;
}

function serveStatic(req, res) {
  let rel = req.url === "/" ? "/index.html" : req.url.split("?")[0];
  rel = path.normalize(rel).replace(/^(\.\.[/\\])+/, "");
  const file = path.join(UI_DIR, rel);
  if (!file.startsWith(UI_DIR)) {
    res.writeHead(403);
    return res.end("forbidden");
  }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404);
    return res.end("not found");
  }
  const ext = path.extname(file);
  res.writeHead(200, { "content-type": MIME[ext] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
}

async function proxyJson(friendUrl, token, method, body) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  let payload;
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const response = await fetch(friendUrl, { method, headers, body: payload });
  const text = await response.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch (_) {
    data = { raw: text };
  }
  return { status: response.status, data };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

  try {
    if (rejectForeignRequest(req, res)) return;

    if (url.pathname === "/api/example-job" && req.method === "GET") {
      return json(res, 200, JSON.parse(fs.readFileSync(EXAMPLE_JOB, "utf8")));
    }

    if (url.pathname === "/api/proxy/health" && req.method === "POST") {
      const { server: friend, token } = await readJson(req);
      if (!friend) return json(res, 400, { error: "server required" });
      // With the token the friend PC also reports its repo root and model.
      const proxied = await proxyJson(`${String(friend).replace(/\/$/, "")}/health`, token, "GET");
      return json(res, proxied.status, proxied.data);
    }

    if (url.pathname === "/api/proxy/job" && req.method === "POST") {
      const body = await readJson(req);
      const friend = String(body.server || "").replace(/\/$/, "");
      if (!friend || !body.token) return json(res, 400, { error: "server and token required" });
      if (!body.job || !body.job.problem) return json(res, 400, { error: "job.problem required" });
      const proxied = await proxyJson(`${friend}/api/job`, body.token, "POST", body.job);
      return json(res, proxied.status, proxied.data);
    }

    const problemProxy = url.pathname.match(/^\/api\/proxy\/job\/([^/]+)\/problem$/);
    if (problemProxy && req.method === "POST") {
      const jobId = encodeURIComponent(decodeURIComponent(problemProxy[1]));
      const body = await readJson(req);
      const friend = String(body.server || "").replace(/\/$/, "");
      if (!friend || !body.token) return json(res, 400, { error: "server and token required" });
      if (!body.problem || typeof body.problem !== "string") {
        return json(res, 400, { error: "problem required" });
      }
      const proxied = await proxyJson(
        `${friend}/api/job/${jobId}/problem`,
        body.token,
        "POST",
        { problem: body.problem }
      );
      return json(res, proxied.status, proxied.data);
    }

    const steerProxy = url.pathname.match(/^\/api\/proxy\/job\/([^/]+)\/steer$/);
    if (steerProxy && req.method === "POST") {
      const jobId = encodeURIComponent(decodeURIComponent(steerProxy[1]));
      const body = await readJson(req);
      const friend = String(body.server || "").replace(/\/$/, "");
      if (!friend || !body.token) return json(res, 400, { error: "server and token required" });
      const proxied = await proxyJson(
        `${friend}/api/job/${jobId}/steer`,
        body.token,
        "POST",
        { problem: body.problem, prompt: body.prompt }
      );
      return json(res, proxied.status, proxied.data);
    }

    // A question about the project: answered as narration, with the code highlighted on the friend PC.
    const askProxy = url.pathname.match(/^\/api\/proxy\/job\/([^/]+)\/ask$/);
    if (askProxy && req.method === "POST") {
      const jobId = encodeURIComponent(decodeURIComponent(askProxy[1]));
      const body = await readJson(req);
      const friend = String(body.server || "").replace(/\/$/, "");
      if (!friend || !body.token) return json(res, 400, { error: "server and token required" });
      if (!body.question || typeof body.question !== "string") return json(res, 400, { error: "question required" });
      const proxied = await proxyJson(`${friend}/api/job/${jobId}/ask`, body.token, "POST", { question: body.question });
      return json(res, proxied.status, proxied.data);
    }

    // Live speed control: forwarded as-is; the friend PC validates and clamps.
    const optionsProxy = url.pathname.match(/^\/api\/proxy\/job\/([^/]+)\/options$/);
    if (optionsProxy && req.method === "POST") {
      const jobId = encodeURIComponent(decodeURIComponent(optionsProxy[1]));
      const body = await readJson(req);
      const friend = String(body.server || "").replace(/\/$/, "");
      if (!friend || !body.token) return json(res, 400, { error: "server and token required" });
      const proxied = await proxyJson(
        `${friend}/api/job/${jobId}/options`,
        body.token,
        "POST",
        { typingDelayMs: body.typingDelayMs, chunkChars: body.chunkChars }
      );
      return json(res, proxied.status, proxied.data);
    }

    const actionMatch = url.pathname.match(/^\/api\/proxy\/job\/([^/]+)\/(pause|resume|cancel)$/);
    if (actionMatch && req.method === "POST") {
      const jobId = encodeURIComponent(decodeURIComponent(actionMatch[1]));
      const action = actionMatch[2];
      const body = await readJson(req);
      const friend = String(body.server || "").replace(/\/$/, "");
      if (!friend || !body.token) return json(res, 400, { error: "server and token required" });
      const proxied = await proxyJson(`${friend}/api/job/${jobId}/${action}`, body.token, "POST");
      return json(res, proxied.status, proxied.data);
    }

    const eventsMatch = url.pathname.match(/^\/api\/proxy\/job\/([^/]+)\/events$/);
    if (eventsMatch && req.method === "POST") {
      const jobId = encodeURIComponent(decodeURIComponent(eventsMatch[1]));
      const body = await readJson(req);
      const friend = String(body.server || "").replace(/\/$/, "");
      if (!friend || !body.token) return json(res, 400, { error: "server and token required" });

      // Stop reading from the friend PC as soon as the browser goes away.
      const upstreamAbort = new AbortController();
      res.on("close", () => upstreamAbort.abort());

      // `since` skips events the page already has (used to read just an answer after a job has ended).
      const since = Math.max(0, Math.floor(Number(body.since) || 0));
      const upstream = await fetch(`${friend}/api/job/${jobId}/events${since ? `?since=${since}` : ""}`, {
        headers: { authorization: `Bearer ${body.token}` },
        signal: upstreamAbort.signal,
      });
      if (!upstream.ok || !upstream.body) {
        return json(res, upstream.status, { error: `upstream events failed: ${upstream.status}` });
      }

      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });

      const reader = upstream.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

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
            let event;
            try {
              event = JSON.parse(line.slice(6));
            } catch (_) {
              continue;
            }
            event.narration = narratePair(event);
            res.write(`data: ${JSON.stringify(event)}\n\n`);
          }
        }
      } catch (err) {
        if (!upstreamAbort.signal.aborted) throw err;
      }
      return res.end();
    }

    if (req.method === "GET") return serveStatic(req, res);
    json(res, 404, { error: "not found" });
  } catch (err) {
    if (!res.headersSent) json(res, 500, { error: String(err.message || err) });
    else res.end();
  }
});

if (require.main === module) {
  server.listen(PORT, "127.0.0.1", () => {
    console.log(`Remote Typist UI  →  http://127.0.0.1:${PORT}`);
    console.log(`Open that URL to start, pause, resume, cancel, and change speed.`);
  });
}

module.exports = { server, PORT };
