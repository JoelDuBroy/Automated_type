(() => {
  const $ = (id) => document.getElementById(id);
  const PROMPT_KEY = "remoteTypist.prompt";
  const SPEED_KEY = "remoteTypist.speed";
  const SCRIPTED_KEY = "remoteTypist.scripted";

  // Model and LLM endpoint are left to the friend PC's own settings.
  const DEFAULT_OPTIONS = {
    typingDelayMs: 96,
    chunkChars: 1,
    humanize: true,
    forceTypoOnce: true,
    requireFailThenPass: true,
    autoSetup: true,
    maxRounds: 5,
  };

  const els = {
    server: $("server"),
    token: $("token"),
    promptText: $("promptText"),
    promptNote: $("promptNote"),
    health: $("health"),
    state: $("state"),
    jobId: $("jobId"),
    feed: $("feed"),
    btnHealth: $("btnHealth"),
    btnLoadExample: $("btnLoadExample"),
    btnSendNow: $("btnSendNow"),
    btnAsk: $("btnAsk"),
    btnStart: $("btnStart"),
    btnPause: $("btnPause"),
    btnResume: $("btnResume"),
    btnCancel: $("btnCancel"),
    btnClear: $("btnClear"),
    speedDelay: $("speedDelay"),
    speedChunk: $("speedChunk"),
    speedValue: $("speedValue"),
    speedNote: $("speedNote"),
    optFailFirst: $("optFailFirst"),
    optTypo: $("optTypo"),
    scriptedNote: $("scriptedNote"),
  };

  let jobId = null;
  let running = false;
  let paused = false;
  let abortStream = null;
  let saveTimer = null;
  let speedTimer = null;
  let eventsSeen = 0; // events received for the current job, so an answer can be read from there on

  function setState(name) {
    els.state.textContent = name;
    els.state.className = `state-${name}`;
  }

  function syncButtons() {
    els.btnStart.disabled = running;
    els.btnPause.disabled = !running || paused;
    els.btnResume.disabled = !running || !paused;
    els.btnCancel.disabled = !running;
    els.optFailFirst.disabled = running;
    els.optTypo.disabled = running;
    describeScripted();
    els.promptNote.textContent = running
      ? "Job live — edit the prompt and Send now to steer immediately."
      : "Edit the prompt, then Start (or Send now after a job is running).";
  }

  function toneFor(type) {
    if (type === "job.done") return "tone-ok";
    if (type === "problem.updated" || type === "prompt.steering" || type === "prompt.applied") return "tone-info";
    if (type === "options.updated") return "tone-info";
    if (type === "options.ignored" || type === "tools.missing" || type === "tools.install.blocked") return "tone-warn";
    if (type.includes("failed") || type === "error" || type === "typing.typo") return "tone-bad";
    if (type === "job.paused" || type === "job.cancel.requested") return "tone-warn";
    if (type.includes("typing") || type.includes("mouse") || type === "save") return "tone-info";
    return "";
  }

  function appendEvent(event) {
    const pair = event.narration || { en: event.type, fr: event.type };
    if (!pair.en && !pair.fr) return;

    const card = document.createElement("article");
    card.className = `card ${toneFor(event.type || "")}`.trim();
    if (event.type === "job.done" && event.status !== "success") {
      card.className = "card tone-bad";
    }
    const time = (event.at || "").slice(11, 19) || "--:--:--";
    card.innerHTML = `
      <div class="top"><span>${time}</span><span>${event.type || ""}</span></div>
      <div class="lines">
        <div class="line en"><span class="lang">EN</span><span>${escapeHtml(pair.en)}</span></div>
        <div class="line fr"><span class="lang">FR</span><span>${escapeHtml(pair.fr)}</span></div>
      </div>
    `;

    // Failed setup/install steps show their output too, so the reason is visible.
    const showsOutput = event.type === "build.end" || event.type === "test.end"
      || ((event.type === "setup.end" || event.type === "install.end") && event.exitCode !== 0);
    if (showsOutput && event.output) {
      const extra = document.createElement("pre");
      extra.className = "extra";
      extra.textContent = String(event.output).split("\n").slice(-10).join("\n");
      card.appendChild(extra);
    }

    els.feed.appendChild(card);
    // Show only the previous and current narration step, not the whole history.
    trimFeed();
  }

  /* ---------------- narration pacing ---------------- */

  // The friend PC emits several events a second (every mouse move, every few
  // keystrokes). Shown raw, nothing stays on screen long enough to read. So the
  // feed advances once every 5–10 seconds: updates that explain something
  // (the plan, a section being written, a result, a failure) are shown in
  // order and never skipped; minor ones only fill a silence, latest first.
  const MIN_GAP_MS = 5000;
  const MAX_GAP_MS = 10000;
  const MAX_WAITING = 8;
  let waiting = []; // significant events, oldest first
  let filler = null; // the most recent minor event
  let lastShownAt = 0;

  // 5: must be seen (state changes, answers).  4: the thread of the session, shown in order.
  // 3: supporting detail, shown when nothing above is waiting.  2: only to break a long silence.
  // 0: mechanics (cursor moves, clicks, keystroke counts) are never narrated; a person does not announce those.
  const WEIGHT = {
    "job.done": 5, error: 5, "tools.install.blocked": 5, "job.paused": 5, "job.resumed": 5,
    "job.cancel.requested": 5, "prompt.steering": 5, "prompt.applied": 5,
    "question.received": 5, answer: 5, "answer.highlight": 5, "answer.failed": 5,

    "job.started": 4, "explore.scan": 4, "round.start": 4, plan: 4, narrate: 4, "file.open": 4,
    "typing.section": 4, "review.start": 4, "review.done": 4, "setup.start": 4, "build.start": 4,
    "build.end": 4, "test.start": 4, "test.end": 4, "round.failed": 4, "setup.recovery": 4,
    "tools.missing": 4, "tools.install.done": 4, "typing.typo": 4, "problem.updated": 4, "options.ignored": 4,

    "file.create.start": 3, "file.create.naming": 3, "folder.create.naming": 3, "file.create.retry": 3,
    "review.fix": 3, "setup.end": 3, "install.start": 3, "install.end": 3, "options.updated": 3,
    "typing.typo.fixed": 3, "file.backup": 3, "demo.notice": 3,

    "mouse.move": 0, "mouse.click": 0, "mouse.scroll": 0, "mouse.decision": 0, "mouse.idle": 0,
    "typing.progress": 0, "typing.delete": 0, "typing.reconciled": 0, save: 0, "options.applied": 0,
    "human.input.ready": 0, "file.create.done": 0, "file.initial": 0, "answer.done": 0, "setup.skip": 0,
  };
  const weightOf = (event) => (event.type in WEIGHT ? WEIGHT[event.type] : 2);

  function queueNarration(event) {
    const pair = event.narration || {};
    if (!pair.en && !pair.fr) return;
    if (weightOf(event) === 0) return;
    if (weightOf(event) >= 4) {
      waiting.push(event);
      // In a burst, let go of the oldest non-critical update rather than fall far behind the friend PC.
      while (waiting.length > MAX_WAITING) {
        const droppable = waiting.findIndex((queued) => weightOf(queued) < 5);
        waiting.splice(droppable >= 0 ? droppable : 0, 1);
      }
    } else if (!filler || weightOf(event) >= weightOf(filler)) {
      filler = event;
    }
  }

  function pumpNarration() {
    const gap = Date.now() - lastShownAt;
    if (gap < MIN_GAP_MS) return;
    let next = null;
    if (waiting.length) next = waiting.shift();
    else if (filler && (weightOf(filler) >= 3 || gap >= MAX_GAP_MS)) next = filler;
    if (!next) return;
    filler = null; // anything minor that was waiting is stale once a newer update is on screen
    lastShownAt = Date.now();
    appendEvent(next);
  }

  function resetNarration() {
    waiting = [];
    filler = null;
    lastShownAt = 0;
  }

  setInterval(pumpNarration, 250);

  /** Keep at most two cards: the step before and the current one. */
  function trimFeed() {
    while (els.feed.childElementCount > 2) {
      els.feed.removeChild(els.feed.firstElementChild);
    }
    const cards = els.feed.children;
    for (let i = 0; i < cards.length; i++) {
      const isCurrent = i === cards.length - 1;
      cards[i].classList.toggle("current", isCurrent);
      cards[i].classList.toggle("previous", !isCurrent);
    }
  }

  function escapeHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function connection() {
    return {
      server: els.server.value.trim().replace(/\/$/, ""),
      token: els.token.value,
    };
  }

  function buildJob() {
    return {
      problem: els.promptText.value,
      files: [],
      repo: "",
      setup: "",
      build: "",
      test: "",
      options: { ...DEFAULT_OPTIONS, ...currentSpeed(), ...currentScripted() },
    };
  }

  /* ---------------- scripted steps (first failure, typo) ---------------- */

  // Both are fixed when a job starts: the friend PC reads them once, so the
  // checkboxes are locked while a job runs and apply to the next one.
  function currentScripted() {
    return {
      requireFailThenPass: els.optFailFirst.checked,
      forceTypoOnce: els.optTypo.checked,
    };
  }

  function describeScripted() {
    const { requireFailThenPass, forceTypoOnce } = currentScripted();
    if (running) {
      els.scriptedNote.textContent = "Locked while a job runs — changes apply to the next job.";
      return;
    }
    const parts = [
      requireFailThenPass
        ? "the first build/test run will fail once before the fix passes"
        : "the job finishes on its first passing run",
      forceTypoOnce ? "one typo is typed and corrected" : "no scripted typo",
    ];
    els.scriptedNote.textContent = `Next job: ${parts.join("; ")}.`;
  }

  function saveScripted() {
    try {
      localStorage.setItem(SCRIPTED_KEY, JSON.stringify(currentScripted()));
    } catch (_) { /* private mode */ }
    describeScripted();
  }

  function restoreScripted() {
    try {
      const saved = JSON.parse(localStorage.getItem(SCRIPTED_KEY) || "null");
      if (saved) {
        els.optFailFirst.checked = saved.requireFailThenPass !== false;
        els.optTypo.checked = saved.forceTypoOnce !== false;
      }
    } catch (_) { /* ignore */ }
    describeScripted();
  }

  /* ---------------- speed control ---------------- */

  function clampInt(value, min, max, fallback) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  function currentSpeed() {
    return {
      typingDelayMs: clampInt(els.speedDelay.value, 5, 300, DEFAULT_OPTIONS.typingDelayMs),
      chunkChars: clampInt(els.speedChunk.value, 1, 200, DEFAULT_OPTIONS.chunkChars),
    };
  }

  function showSpeed() {
    els.speedValue.textContent = `${currentSpeed().typingDelayMs} ms / key`;
  }

  function restoreSpeed() {
    try {
      const saved = JSON.parse(localStorage.getItem(SPEED_KEY) || "null");
      if (saved) {
        els.speedDelay.value = clampInt(saved.typingDelayMs, 5, 300, DEFAULT_OPTIONS.typingDelayMs);
        els.speedChunk.value = clampInt(saved.chunkChars, 1, 200, DEFAULT_OPTIONS.chunkChars);
      }
    } catch (_) { /* ignore */ }
    showSpeed();
  }

  /** Push the current speed to the friend PC; takes effect on its next keystroke. */
  async function sendSpeed() {
    const speed = currentSpeed();
    try {
      localStorage.setItem(SPEED_KEY, JSON.stringify(speed));
    } catch (_) { /* private mode */ }
    if (!running || !jobId) {
      els.speedNote.textContent = "Saved — the next job starts at this speed.";
      return;
    }
    const res = await fetch(`/api/proxy/job/${encodeURIComponent(jobId)}/options`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...connection(), ...speed }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "speed change failed");
    const applied = data.options || speed;
    els.speedNote.textContent = `Friend PC is now typing at ${applied.typingDelayMs} ms / key, ${applied.chunkChars || 1} character(s) per keystroke.`;
  }

  function scheduleSpeed() {
    showSpeed();
    clearTimeout(speedTimer);
    speedTimer = setTimeout(() => {
      sendSpeed().catch((err) => {
        els.speedNote.textContent = `Speed change failed: ${err.message}`;
      });
    }, 200);
  }

  function savePrompt() {
    try {
      localStorage.setItem(PROMPT_KEY, els.promptText.value);
    } catch (_) { /* private mode */ }
  }

  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(savePrompt, 250);
  }

  function restorePrompt() {
    try {
      const saved = localStorage.getItem(PROMPT_KEY);
      if (saved != null && saved !== "") {
        els.promptText.value = saved;
      }
    } catch (_) { /* ignore */ }
  }

  async function loadExample() {
    const res = await fetch("/api/example-job");
    const job = await res.json();
    els.promptText.value = job.problem || "";
    savePrompt();
    els.promptNote.textContent = "Example loaded.";
  }

  async function sendNow() {
    const prompt = els.promptText.value.trim();
    if (!prompt) {
      alert("Prompt is empty.");
      return;
    }
    savePrompt();

    if (!running || !jobId) {
      els.promptNote.textContent = "No active job yet — press Start first, then Send now to steer.";
      return;
    }

    els.promptNote.textContent = "Steering friend PC…";
    const res = await fetch(`/api/proxy/job/${encodeURIComponent(jobId)}/steer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...connection(),
        problem: prompt,
        prompt,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "steer failed");
    els.promptNote.textContent = "Sent — friend PC is re-planning under this prompt.";
    if (paused) {
      paused = false;
      setState("running");
      syncButtons();
    }
  }

  async function checkHealth() {
    els.health.textContent = "checking…";
    try {
      const res = await fetch("/api/proxy/health", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(connection()),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || res.statusText);
      // Show which model and LLM host the friend PC will call, so a provider mix-up is visible up front.
      const llm = [data.model, data.llmHost].filter(Boolean).join(" @ ");
      els.health.textContent = data.mock
        ? "ok (mock)"
        : ["ok", data.root, llm].filter(Boolean).join(" · ") || "ok";
      els.health.className = "status";
    } catch (err) {
      els.health.textContent = `failed: ${err.message}`;
      els.health.className = "status muted";
    }
  }

  async function jobAction(action) {
    if (!jobId) return;
    const res = await fetch(`/api/proxy/job/${encodeURIComponent(jobId)}/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(connection()),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `${action} failed`);
  }

  /**
   * Read a job's event stream from event number `since`, handing each event to
   * `onEvent`; reading stops when it returns true. `eventsSeen` keeps count so a
   * later read (an answer after the job has ended) can pick up where this left off.
   */
  async function readEvents(id, since, controller, onEvent) {
    const res = await fetch(`/api/proxy/job/${encodeURIComponent(id)}/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...connection(), since }),
      signal: controller.signal,
    });
    if (!res.ok || !res.body) throw new Error(`event stream failed: ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() || "";
      for (const block of blocks) {
        const line = block.split("\n").find((l) => l.startsWith("data: "));
        if (!line) continue;
        eventsSeen += 1;
        if (onEvent(JSON.parse(line.slice(6)))) {
          controller.abort();
          return;
        }
      }
    }
  }

  /**
   * Ask a question about the project of the current (or last) job. The answer
   * comes back as narration; the friend PC highlights the code it refers to.
   * A requirement change is "Send now"; this changes nothing in the code.
   */
  async function askNow() {
    const question = els.promptText.value.trim();
    if (!question) {
      alert("Type the question in the prompt box first.");
      return;
    }
    if (!jobId) {
      els.promptNote.textContent = "Start a job first: a question is answered about that job's project.";
      return;
    }
    els.promptNote.textContent = "Asking…";
    const res = await fetch(`/api/proxy/job/${encodeURIComponent(jobId)}/ask`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...connection(), question }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "question was not accepted");
    els.promptNote.textContent = "Question sent. The answer appears in the narration below.";
    if (running) return; // the job's own stream is open and will carry the answer

    // The job has ended, so its stream is closed: read just the events that follow the question.
    const controller = new AbortController();
    const since = Number.isFinite(Number(data.events)) ? Number(data.events) : eventsSeen;
    try {
      await readEvents(jobId, since, controller, (event) => {
        queueNarration(event);
        return event.type === "answer.done";
      });
    } catch (err) {
      if (err.name !== "AbortError") throw err;
    }
  }

  async function startJob() {
    const job = buildJob();
    if (!job.problem || !String(job.problem).trim()) {
      alert("Prompt is empty.");
      return;
    }
    savePrompt();

    running = true;
    paused = false;
    setState("running");
    syncButtons();
    resetNarration();

    try {
      const res = await fetch("/api/proxy/job", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...connection(), job }),
      });
      const created = await res.json();
      if (!res.ok) throw new Error(created.error || "job rejected");
      jobId = created.jobId;
      els.jobId.textContent = jobId;
      syncButtons();

      abortStream = new AbortController();
      eventsSeen = 0;
      await readEvents(jobId, 0, abortStream, (event) => {
        if (event.type === "job.paused") {
          paused = true;
          setState("paused");
          syncButtons();
        }
        if (event.type === "job.resumed" || event.type === "prompt.steering") {
          paused = false;
          setState("running");
          syncButtons();
        }
        // State and buttons above react at once; the narration itself is paced for reading.
        queueNarration(event);
        if (event.type === "job.done") {
          running = false;
          paused = false;
          setState(event.status === "success" ? "success" : "failed");
          syncButtons();
          return true; // stop reading
        }
        return false;
      });
    } catch (err) {
      if (err.name !== "AbortError") {
        appendEvent({
          type: "error",
          at: new Date().toISOString(),
          message: err.message,
          narration: {
            en: `Something broke on my side: ${err.message}`,
            fr: `Quelque chose a cassé de mon côté : ${err.message}`,
          },
        });
        setState("failed");
      }
    } finally {
      running = false;
      syncButtons();
    }
  }

  els.promptText.addEventListener("input", () => {
    scheduleSave();
  });

  els.btnHealth.addEventListener("click", () => checkHealth().catch(console.error));
  els.btnLoadExample.addEventListener("click", () => loadExample().catch(console.error));
  els.btnSendNow.addEventListener("click", () => sendNow().catch((e) => alert(e.message)));
  els.btnAsk.addEventListener("click", () => askNow().catch((e) => alert(e.message)));
  els.btnStart.addEventListener("click", () => startJob().catch(console.error));
  els.btnPause.addEventListener("click", () => jobAction("pause").catch((e) => alert(e.message)));
  els.btnResume.addEventListener("click", () => jobAction("resume").catch((e) => alert(e.message)));
  els.btnCancel.addEventListener("click", () => jobAction("cancel").catch((e) => alert(e.message)));
  els.btnClear.addEventListener("click", () => {
    els.feed.innerHTML = "";
    resetNarration();
  });
  els.speedDelay.addEventListener("input", scheduleSpeed);
  els.speedChunk.addEventListener("input", scheduleSpeed);
  els.optFailFirst.addEventListener("change", saveScripted);
  els.optTypo.addEventListener("change", saveScripted);

  els.promptText.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      if (running) sendNow().catch((err) => alert(err.message));
      else startJob().catch((err) => alert(err.message));
    }
  });

  (async () => {
    restorePrompt();
    restoreSpeed();
    restoreScripted();
    if (!els.promptText.value.trim()) {
      await loadExample().catch(console.error);
    }
    syncButtons();
    setState("idle");
  })();
})();
