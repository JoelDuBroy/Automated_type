/*
 * Drives applyStep()/typeText() against a simulated editor that behaves like
 * VS Code where it matters for typing: Enter auto-indents, "{" "(" "[" insert
 * their closing partner, Enter between a pair opens three lines, and typing a
 * closer over an auto-inserted one steps over it.
 *
 * It is a model, not VS Code. What it proves is the logic: that text ends up
 * exactly as intended whichever order it is typed in, and that the typing code
 * copes with an editor that adds characters on its own.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Module = require("module");

// Typing waits a few milliseconds per key; run those waits on the next tick so tests stay quick.
global.setTimeout = (fn, _ms, ...args) => {
  setImmediate(fn, ...args);
  return 0;
};

/* ---------------- simulated editor ---------------- */

class Position {
  constructor(line, character) {
    this.line = line;
    this.character = character;
  }
}
class Range {
  constructor(start, end) {
    this.start = start;
    this.end = end;
  }
}
class Selection {
  constructor(anchor, active) {
    this.anchor = anchor;
    this.active = active;
    const forward = anchor.line < active.line || (anchor.line === active.line && anchor.character <= active.character);
    this.start = forward ? anchor : active;
    this.end = forward ? active : anchor;
  }
  get isEmpty() {
    return this.start.line === this.end.line && this.start.character === this.end.character;
  }
}

const CLOSER = { "{": "}", "(": ")", "[": "]" };
const INDENT_UNIT = "    "; // the editor indents with 4 spaces; the test code uses 2, so the two disagree

class FakeDocument {
  constructor(fsPath, text) {
    this.fsPath = fsPath;
    this.text = text;
    this.version = 1;
  }
  get lines() {
    return this.text.split("\n");
  }
  get lineCount() {
    return this.lines.length;
  }
  lineAt(n) {
    const text = this.lines[n];
    if (text === undefined) throw new Error(`no line ${n}`);
    return { text, range: new Range(new Position(n, 0), new Position(n, text.length)) };
  }
  getText() {
    return this.text;
  }
  offsetAt(pos) {
    const lines = this.lines;
    let offset = 0;
    for (let i = 0; i < pos.line; i++) offset += lines[i].length + 1;
    return offset + Math.min(pos.character, lines[pos.line].length);
  }
  positionAt(offset) {
    const before = this.text.slice(0, offset).split("\n");
    return new Position(before.length - 1, before[before.length - 1].length);
  }
  async save() {
    fs.writeFileSync(this.fsPath, this.text);
    return true;
  }
}

class FakeEditor {
  constructor(document, behaviour) {
    this.document = document;
    this.behaviour = behaviour; // { autoIndent, autoClose }
    this.selection = new Selection(new Position(0, 0), new Position(0, 0));
    this.visibleRanges = [];
    this.pendingAuto = []; // closers the editor inserted itself and will let you type over
    this.wholeBufferEdits = 0;
    this.keystrokes = [];
  }
  revealRange() {}
  setCursor(offset) {
    const pos = this.document.positionAt(offset);
    this.selection = new Selection(pos, pos);
  }
  splice(from, to, insert, cursor) {
    this.document.text = this.document.text.slice(0, from) + insert + this.document.text.slice(to);
    this.document.version++;
    this.setCursor(cursor === undefined ? from + insert.length : cursor);
  }
  async edit(callback) {
    const ops = [];
    callback({
      replace: (range, text) => ops.push({ range, text }),
      delete: (range) => ops.push({ range, text: "" }),
      insert: (pos, text) => ops.push({ range: new Range(pos, pos), text }),
    });
    ops.sort((a, b) => this.document.offsetAt(b.range.start) - this.document.offsetAt(a.range.start));
    for (const op of ops) {
      const from = this.document.offsetAt(op.range.start);
      const to = this.document.offsetAt(op.range.end);
      if (from === 0 && to === this.document.text.length && this.document.text.length > 0) this.wholeBufferEdits++;
      this.splice(from, to, op.text);
    }
    return true;
  }
  type(text) {
    this.keystrokes.push(text);
    const doc = this.document;
    const from = doc.offsetAt(this.selection.start);
    const to = doc.offsetAt(this.selection.end);
    if (from !== to) {
      this.splice(from, to, "");
    }
    const at = doc.offsetAt(this.selection.active);
    const full = doc.text;
    const lineStart = full.lastIndexOf("\n", at - 1) + 1;
    const beforeCursor = full.slice(lineStart, at);
    const next = full[at];

    if (text === "\n") {
      if (!this.behaviour.autoIndent) return this.splice(at, at, "\n");
      const indent = (beforeCursor.match(/^[ \t]*/) || [""])[0];
      const opens = /[{([:]\s*$/.test(beforeCursor);
      const prev = full[at - 1];
      if (opens && CLOSER[prev] && next === CLOSER[prev]) {
        // Enter between an auto-closed pair: body line plus the closer on its own line.
        const insert = `\n${indent}${INDENT_UNIT}\n${indent}`;
        return this.splice(at, at, insert, at + 1 + indent.length + INDENT_UNIT.length);
      }
      return this.splice(at, at, `\n${indent}${opens ? INDENT_UNIT : ""}`);
    }
    if (this.behaviour.autoClose && CLOSER[text] && (next === undefined || /[\s)}\]]/.test(next))) {
      this.pendingAuto.push(CLOSER[text]);
      return this.splice(at, at, text + CLOSER[text], at + 1);
    }
    if (this.behaviour.autoClose && next === text && this.pendingAuto.includes(text)) {
      this.pendingAuto.splice(this.pendingAuto.lastIndexOf(text), 1);
      return this.setCursor(at + 1); // type over the closer the editor already put there
    }
    if (this.behaviour.autoIndent && text === "}" && beforeCursor && !beforeCursor.trim()) {
      // A closing brace on a blank line snaps back one indent level.
      const keep = beforeCursor.slice(0, Math.max(0, beforeCursor.length - INDENT_UNIT.length));
      return this.splice(lineStart, at, `${keep}}`);
    }
    return this.splice(at, at, text);
  }
  deleteLeft() {
    const doc = this.document;
    const from = doc.offsetAt(this.selection.start);
    const to = doc.offsetAt(this.selection.end);
    if (from !== to) return this.splice(from, to, "");
    if (from > 0) this.splice(from - 1, from, "");
  }
}

let activeEditor = null;
let editorBehaviour = { autoIndent: true, autoClose: true };
const commandsSeen = [];

const vscodeStub = {
  Position,
  Range,
  Selection,
  TextEditorRevealType: { InCenterIfOutsideViewport: 2 },
  Uri: { file: (fsPath) => ({ fsPath }) },
  workspace: {
    getConfiguration: () => ({ get: (_key, fallback) => fallback }),
    workspaceFolders: [],
    fs: {
      stat: async (uri) => fs.statSync(uri.fsPath),
      writeFile: async (uri, buffer) => {
        fs.mkdirSync(path.dirname(uri.fsPath), { recursive: true });
        fs.writeFileSync(uri.fsPath, buffer);
      },
    },
    openTextDocument: async (uri) => new FakeDocument(uri.fsPath, fs.readFileSync(uri.fsPath, "utf8")),
  },
  window: {
    showTextDocument: async (document) => {
      activeEditor = new FakeEditor(document, editorBehaviour);
      return activeEditor;
    },
  },
  commands: {
    executeCommand: async (command, args) => {
      commandsSeen.push(command);
      if (command === "type") activeEditor.type(args.text);
      else if (command === "deleteLeft") activeEditor.deleteLeft();
    },
  },
};

const originalLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === "vscode") return vscodeStub;
  return originalLoad.call(this, request, ...rest);
};
const {
  applyStep, typeText, dismissStrayToasts, reviewPendingTypos, findMistypedCharacters,
  showHighlights, sanitizeHighlights,
} = require("../extension.js")._test;
test.after(() => {
  Module._load = originalLoad;
});

/* ---------------- samples ---------------- */

const JS_MODULE = [
  "const SEPARATOR = \"-\";",
  "",
  "/**",
  " * Turn a title into a URL slug.",
  " * Non-strings give an empty slug rather than an error.",
  " */",
  "function slugify(text) {",
  "  if (typeof text !== \"string\") return \"\";",
  "  const lowered = text.trim().toLowerCase();",
  "  // One pass: every run of other characters becomes a single separator.",
  "  const joined = lowered.replace(/[^a-z0-9]+/g, SEPARATOR);",
  "  return joined.replace(/^-+|-+$/g, \"\");",
  "}",
  "",
  "/** True when the value is already a slug. */",
  "function isSlug(value) {",
  "  return typeof value === \"string\" && /^[a-z0-9-]+$/.test(value);",
  "}",
  "",
  "module.exports = { slugify, isSlug };",
].join("\n");

const JAVA_CLASS = [
  "package demo;",
  "",
  "import java.util.Locale;",
  "",
  "/** String helpers. */",
  "public final class StringUtils {",
  "    private StringUtils() {",
  "    }",
  "",
  "    /** Turn a title into a URL slug. */",
  "    public static String slugify(String text) {",
  "        if (text == null) {",
  "            return \"\";",
  "        }",
  "        String lowered = text.trim().toLowerCase(Locale.ROOT);",
  "        return lowered.replaceAll(\"[^a-z0-9]+\", \"-\");",
  "    }",
  "",
  "    public static boolean isSlug(String value) {",
  "        return value != null && value.matches(\"[a-z0-9-]+\");",
  "    }",
  "}",
].join("\n");

const PYTHON = [
  "import re",
  "",
  "",
  "def slugify(text):",
  "    \"\"\"Turn a title into a URL slug.\"\"\"",
  "    if not isinstance(text, str):",
  "        return \"\"",
  "    lowered = text.strip().lower()",
  "    return re.sub(r\"[^a-z0-9]+\", \"-\", lowered).strip(\"-\")",
  "",
  "",
  "def is_slug(value):",
  "    return isinstance(value, str) and bool(re.fullmatch(r\"[a-z0-9-]+\", value))",
].join("\n");

function workspace(files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rt-edit-"));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return root;
}

/**
 * Run one edit step. Random typing slips are off by default (a fixed "random"
 * of 0.5 never triggers one), so tests that inspect what was typed are stable;
 * pass `random` to exercise them.
 */
async function runStep(root, step, options = {}, behaviour = { autoIndent: true, autoClose: true }, random = () => 0.5) {
  editorBehaviour = behaviour;
  const events = [];
  const opts = Object.assign(
    { typingDelayMs: 1, chunkChars: 1, humanize: true, forceTypoOnce: false, _typoDone: true },
    options
  );
  const realRandom = Math.random;
  Math.random = random;
  try {
    await applyStep(step, root, opts, (event) => events.push(event));
  } finally {
    Math.random = realRandom;
  }
  return { events, opts, editor: activeEditor, onDisk: fs.readFileSync(path.join(root, step.file), "utf8") };
}

/** A repeatable pseudo-random source. */
function lcg(seed) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
}

/* ---------------- tests ---------------- */

test("a new file is written frame first, then the body, and ends up exactly as intended", async () => {
  const root = workspace();
  const { events, editor, onDisk } = await runStep(root, { file: "src/slugify.js", startLine: 1, endLine: 1, text: JS_MODULE });

  assert.equal(onDisk, JS_MODULE);
  assert.equal(editor.document.getText(), JS_MODULE);

  const sections = events.filter((event) => event.type === "typing.section");
  assert.deepEqual(sections.map((s) => s.phase), ["frame", "body"]);
  assert.equal(sections[1].label, "function slugify(text)");
  assert.deepEqual(sections.map((s) => `${s.part}/${s.of}`), ["1/2", "2/2"]);

  // The body really was typed after the frame: the export line was typed before the body's first line.
  const typed = editor.keystrokes.join("");
  assert.ok(typed.indexOf("module.exports") < typed.indexOf("const lowered"), "frame before body");
  assert.ok(typed.indexOf("function isSlug") < typed.indexOf("const lowered"), "all signatures before the first body");
});

test("the same result when the editor adds nothing on its own", async () => {
  const root = workspace();
  const plain = { autoIndent: false, autoClose: false };
  const { editor, onDisk, events } = await runStep(root, { file: "a.js", startLine: 1, endLine: 1, text: JS_MODULE }, {}, plain);
  assert.equal(onDisk, JS_MODULE);
  // With a passive editor nothing ever needs correcting.
  assert.equal(editor.wholeBufferEdits, 0);
  assert.ok(!events.some((event) => event.type === "typing.reconciled"));
});

test("auto-indent and auto-closed braces are absorbed instead of piling up", async () => {
  const root = workspace();
  const { editor, events, onDisk } = await runStep(root, { file: "a.js", startLine: 1, endLine: 1, text: JS_MODULE });
  assert.equal(onDisk, JS_MODULE);
  // The editor indents with 4 spaces and closes braces itself; the typing code adjusts as it goes,
  // so the buffer never has to be replaced wholesale and no final correction is reported.
  assert.equal(editor.wholeBufferEdits, 0, "no whole-buffer correction was needed");
  assert.ok(!events.some((event) => event.type === "typing.reconciled"));
});

test("a class is typed in three passes: file frame, member signatures, method body", async () => {
  const root = workspace();
  const { events, onDisk, editor } = await runStep(root, { file: "src/StringUtils.java", startLine: 1, endLine: 1, text: JAVA_CLASS });
  assert.equal(onDisk, JAVA_CLASS);
  const sections = events.filter((event) => event.type === "typing.section");
  assert.deepEqual(sections.map((s) => [s.phase, s.depth]), [["frame", 0], ["frame", 1], ["body", 2]]);
  const typed = editor.keystrokes.join("");
  assert.ok(typed.indexOf("public static boolean isSlug") < typed.indexOf("String lowered"), "signatures before bodies");
});

test("Python: definitions first, then the function body", async () => {
  const root = workspace();
  const { events, onDisk } = await runStep(root, { file: "slug.py", startLine: 1, endLine: 1, text: PYTHON });
  assert.equal(onDisk, PYTHON);
  assert.deepEqual(events.filter((e) => e.type === "typing.section").map((s) => s.phase), ["frame", "body"]);
});

test("short edits and outlineFirst:false are typed straight through", async () => {
  const root = workspace();
  const short = "function add(a, b) {\n  return a + b;\n}";
  const first = await runStep(root, { file: "add.js", startLine: 1, endLine: 1, text: short });
  assert.equal(first.onDisk, short);
  assert.ok(!first.events.some((event) => event.type === "typing.section"));

  const linear = await runStep(root, { file: "b.js", startLine: 1, endLine: 1, text: JS_MODULE }, { outlineFirst: false });
  assert.equal(linear.onDisk, JS_MODULE);
  assert.ok(!linear.events.some((event) => event.type === "typing.section"));
  const typed = linear.editor.keystrokes.join("");
  assert.ok(typed.indexOf("const lowered") < typed.indexOf("module.exports"), "top to bottom");
});

test("replacing lines in the middle of a file keeps its neighbours intact", async () => {
  const original = "line one\nline two\nline three\nline four\nline five";
  const root = workspace({ "notes.txt": original });
  const { onDisk, events } = await runStep(root, { file: "notes.txt", startLine: 2, endLine: 3, text: "SECOND\nTHIRD\nEXTRA" });
  assert.equal(onDisk, "line one\nSECOND\nTHIRD\nEXTRA\nline four\nline five");
  assert.deepEqual(events.find((event) => event.type === "typing.delete"), { type: "typing.delete", path: "notes.txt", lines: 2 });
});

test("replacing a block inside existing code outlines within its surroundings", async () => {
  const original = ["// header", "const keep = 1;", "PLACEHOLDER", "const tail = 2;", ""].join("\n");
  const root = workspace({ "mid.js": original });
  const { onDisk, events } = await runStep(root, { file: "mid.js", startLine: 3, endLine: 3, text: JS_MODULE });
  assert.equal(onDisk, ["// header", "const keep = 1;", JS_MODULE, "const tail = 2;", ""].join("\n"));
  assert.ok(events.some((event) => event.type === "typing.section" && event.phase === "body"));
});

test("inserting, appending, and editing an empty file", async () => {
  // endLine before startLine means "insert here, replace nothing".
  const root = workspace({ "a.txt": "one\ntwo\nthree", "b.txt": "one", "c.txt": "", "d.txt": "one\ntwo" });
  assert.equal((await runStep(root, { file: "a.txt", startLine: 2, endLine: 1, text: "NEW" })).onDisk, "one\nNEW\ntwo\nthree");
  assert.equal((await runStep(root, { file: "d.txt", startLine: 1, endLine: 0, text: "TOP" })).onDisk, "TOP\none\ntwo");
  // A start line past the end appends.
  assert.equal((await runStep(root, { file: "b.txt", startLine: 5, text: "two\nthree" })).onDisk, "one\ntwo\nthree");
  assert.equal((await runStep(root, { file: "c.txt", startLine: 1, text: "only" })).onDisk, "only");
});

test("deleting lines with empty text leaves one empty line, as before", async () => {
  const root = workspace({ "a.txt": "one\ntwo\nthree\nfour" });
  assert.equal((await runStep(root, { file: "a.txt", startLine: 2, endLine: 3, text: "" })).onDisk, "one\n\nfour");
});

test("the one scripted typo and random slips still leave the exact text", async () => {
  const root = workspace();
  for (const seed of [7, 21, 99]) {
    const { onDisk, events } = await runStep(
      root,
      { file: `t${seed}.js`, startLine: 1, endLine: 1, text: JS_MODULE },
      { forceTypoOnce: true, _typoDone: false },
      { autoIndent: true, autoClose: true },
      lcg(seed)
    );
    assert.equal(onDisk, JS_MODULE, `seed ${seed}`);
    assert.ok(events.some((event) => event.type === "typing.typo"));
    assert.ok(events.some((event) => event.type === "typing.typo.fixed"));
  }
});

test("some slips are left in while typing and fixed when the code is read back", async () => {
  const root = workspace();
  const pending = new Map();
  // A source that makes slips frequent, so a short file is sure to contain some.
  const eager = (() => {
    const next = lcg(5);
    return () => next() * 0.2; // every value is low: slips happen, and many are left in
  })();
  const { onDisk, events, opts } = await runStep(
    root,
    { file: "src/slugify.js", startLine: 1, endLine: 1, text: JS_MODULE },
    { _pendingReview: pending },
    { autoIndent: true, autoClose: true },
    eager
  );

  // After typing: the file is saved with a few wrong letters still in it, and is queued for review.
  assert.notEqual(onDisk, JS_MODULE, "typos were left in");
  assert.equal(onDisk.length, JS_MODULE.length, "only letters swapped in place — nothing added or lost");
  const leftIn = findMistypedCharacters(onDisk, JS_MODULE);
  assert.ok(leftIn.length >= 1 && leftIn.length <= 6, `left in: ${leftIn.length}`);
  for (const typo of leftIn) {
    assert.match(typo.wrong, /^[a-z]+$/i);
    assert.match(typo.right, /^[a-z]+$/i);
  }
  assert.equal(pending.get("src/slugify.js"), JS_MODULE);
  assert.ok(!events.some((event) => event.type.startsWith("review.")), "nothing is fixed during typing");

  // Reading it back before the run: each one is selected and retyped; the file ends up exact.
  const reviewEvents = [];
  await reviewPendingTypos(root, opts, (event) => reviewEvents.push(event));
  assert.equal(fs.readFileSync(path.join(root, "src/slugify.js"), "utf8"), JS_MODULE);
  assert.equal(pending.size, 0);
  assert.deepEqual(reviewEvents.filter((e) => e.type !== "review.fix").map((e) => e.type), ["review.start", "review.done"]);
  const fixes = reviewEvents.filter((event) => event.type === "review.fix");
  assert.equal(fixes.length, leftIn.length);
  assert.deepEqual(fixes.map((f) => [f.line, f.wrong, f.right]), leftIn.map((t) => [t.line + 1, t.wrong, t.right]));
  assert.equal(activeEditor.wholeBufferEdits, 0, "fixed by retyping the letters, not by replacing the file");
});

test("without a job nothing is ever left in, and a quiet review just puts the file right", async () => {
  const root = workspace();
  const eager = (() => {
    const next = lcg(5);
    return () => next() * 0.2;
  })();
  // No _pendingReview (not inside a job): every slip is corrected on the spot.
  const plain = await runStep(root, { file: "a.js", startLine: 1, endLine: 1, text: JS_MODULE }, {}, undefined, eager);
  assert.equal(plain.onDisk, JS_MODULE);

  // deferTypos:false switches it off inside a job too.
  const off = new Map();
  const noDefer = await runStep(root, { file: "b.js", startLine: 1, endLine: 1, text: JS_MODULE }, { _pendingReview: off, deferTypos: false }, undefined, eager);
  assert.equal(noDefer.onDisk, JS_MODULE);
  assert.equal(off.size, 0);

  // Cancelled or steered: no cursor work, the file is simply made correct.
  const pending = new Map();
  const left = await runStep(root, { file: "c.js", startLine: 1, endLine: 1, text: JS_MODULE }, { _pendingReview: pending }, undefined, eager);
  assert.notEqual(left.onDisk, JS_MODULE);
  const quietEvents = [];
  await reviewPendingTypos(root, left.opts, (event) => quietEvents.push(event), { quiet: true });
  assert.equal(fs.readFileSync(path.join(root, "c.js"), "utf8"), JS_MODULE);
  assert.deepEqual(quietEvents, []);
  assert.equal(pending.size, 0);
});

test("a file with typos waiting is read back before it is edited again", async () => {
  const root = workspace();
  const pending = new Map();
  const eager = (() => {
    const next = lcg(5);
    return () => next() * 0.2;
  })();
  await runStep(root, { file: "m.js", startLine: 1, endLine: 1, text: JS_MODULE }, { _pendingReview: pending }, undefined, eager);
  assert.equal(pending.size, 1);

  // A second edit to the same file: the leftover typos are fixed first, then the new line goes in.
  const second = await runStep(root, { file: "m.js", startLine: 1, endLine: 1, text: "const SEPARATOR = \"_\";" }, { _pendingReview: pending });
  assert.ok(second.events.some((event) => event.type === "review.fix"));
  assert.equal(second.onDisk, JS_MODULE.replace("const SEPARATOR = \"-\";", "const SEPARATOR = \"_\";"));
  assert.equal(pending.size, 0);
});

test("findMistypedCharacters reports swapped letters and refuses anything else", () => {
  assert.deepEqual(findMistypedCharacters("abc\ndef", "abc\ndef"), []);
  assert.deepEqual(findMistypedCharacters("abx\ndwf", "abc\ndef"), [
    { line: 0, character: 2, wrong: "x", right: "c" },
    { line: 1, character: 1, wrong: "w", right: "e" },
  ]);
  // Neighbouring wrong letters are one fix.
  assert.deepEqual(findMistypedCharacters("hxylo", "hello"), [{ line: 0, character: 1, wrong: "xy", right: "el" }]);
  // Different length means it is not just mistyped letters.
  assert.equal(findMistypedCharacters("abcd", "abc"), null);
});

test("pointing at code selects exactly the lines named and reports each one", async () => {
  const root = workspace({ "src/slugify.js": JS_MODULE, "other.txt": "one\ntwo\nthree" });
  editorBehaviour = { autoIndent: true, autoClose: true };
  const events = [];
  const selections = [];
  const highlights = sanitizeHighlights([
    { file: "src/slugify.js", startLine: 7, endLine: 9, note: "This is where non-strings are turned away." },
    { file: "other.txt", startLine: 2, note: "A single line." },
    { file: "missing.js", startLine: 1, endLine: 2, note: "Does not exist." },
    { file: "src/slugify.js", startLine: 900, endLine: 950, note: "Past the end." }, // dropped: only three are kept
  ]);
  assert.equal(highlights.length, 3);

  await showHighlights(root, highlights, { typingDelayMs: 1 }, (event) => {
    events.push(event);
    if (event.type === "answer.highlight") {
      const s = activeEditor.selection;
      selections.push([s.start.line, s.start.character, s.end.line, s.end.character]);
    }
  }, "answer");

  const shown = events.filter((event) => event.type === "answer.highlight");
  assert.deepEqual(shown.map((e) => [e.path, e.startLine, e.endLine]), [["src/slugify.js", 7, 9], ["other.txt", 2, 2]]);
  assert.equal(shown[0].note, "This is where non-strings are turned away.");
  // Lines 7–9 selected from the start of line 7 to the end of line 9 (zero-based 6..8).
  const lines = JS_MODULE.split("\n");
  assert.deepEqual(selections[0], [6, 0, 8, lines[8].length]);
  assert.deepEqual(selections[1], [1, 0, 1, 3]);
  assert.ok(activeEditor.selection.isEmpty, "the selection is released afterwards");
});

test("highlight entries are validated before use", () => {
  assert.deepEqual(sanitizeHighlights(null), []);
  assert.deepEqual(sanitizeHighlights([{ file: "", startLine: 1 }, { startLine: 2 }, { file: "a.js", startLine: "x" }, { file: "a.js", startLine: 0 }]), []);
  assert.deepEqual(sanitizeHighlights([{ file: " a.js ", startLine: "3", endLine: 1, note: 5 }]), [
    { file: "a.js", startLine: 3, endLine: 3, note: "" },
  ]);
});

test("typeText on its own does not duplicate what the editor inserted", async () => {
  editorBehaviour = { autoIndent: true, autoClose: true };
  const doc = new FakeDocument("unused", "");
  activeEditor = new FakeEditor(doc, editorBehaviour);
  const text = "function f(list) {\n  for (const item of list) {\n    use(item[0]);\n  }\n}";
  await typeText(activeEditor, text, { typingDelayMs: 1, chunkChars: 1, humanize: true, forceTypoOnce: false, _typoDone: true }, () => {}, "f.js");
  assert.equal(doc.getText(), text);
});

test("pop-up notifications are hidden between actions, never right after the extension's own notice", async () => {
  commandsSeen.length = 0;
  await dismissStrayToasts();
  assert.deepEqual(commandsSeen, ["notifications.hideToasts"]);

  // Every step starts by clearing stray toasts.
  commandsSeen.length = 0;
  const root = workspace();
  await runStep(root, { file: "n.txt", startLine: 1, text: "x" });
  assert.equal(commandsSeen.filter((c) => c === "notifications.hideToasts").length, 1);
});
