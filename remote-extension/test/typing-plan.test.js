const test = require("node:test");
const assert = require("node:assert/strict");

const { planOutline, indentOf } = require("../typing-plan.js");

const JS = [
  "const fs = require(\"fs\");",            // 0
  "const path = require(\"path\");",        // 1
  "",                                        // 2
  "/** Turn a title into a URL slug. */",    // 3
  "function slugify(text) {",                // 4
  "  if (typeof text !== \"string\") return \"\";", // 5
  "  const lowered = text.trim().toLowerCase();",   // 6
  "  return lowered.replace(/[^a-z0-9]+/g, \"-\");", // 7
  "}",                                       // 8
  "",                                        // 9
  "function isSlug(value) {",                // 10
  "  return /^[a-z0-9-]+$/.test(value);",    // 11
  "}",                                       // 12
  "",                                        // 13
  "module.exports = { slugify, isSlug };",   // 14
].join("\n");

/** Replay a plan the way the extension does and return the lines in the order they end up. */
function replay(text, plan) {
  const lines = text.split("\n");
  const present = new Array(lines.length).fill(false);
  for (const group of plan) {
    // The invariant the typing code relies on: one continuous insertion right after the anchor.
    if (group.anchor >= 0) assert.equal(present[group.anchor], true, "anchor must already be typed");
    const last = group.indices[group.indices.length - 1];
    for (let i = group.anchor + 1; i <= last; i++) {
      assert.equal(present[i], false, `line ${i} between the anchor and the group must not exist yet`);
    }
    for (let k = 1; k < group.indices.length; k++) assert.ok(group.indices[k] > group.indices[k - 1], "ascending");
    for (const i of group.indices) present[i] = true;
  }
  assert.ok(present.every(Boolean), "every line is typed exactly once");
  const typed = plan.reduce((sum, group) => sum + group.indices.length, 0);
  assert.equal(typed, lines.length, "no line is typed twice");
}

test("short or flat text is typed straight through", () => {
  assert.equal(planOutline("const a = 1;\nconst b = 2;"), null);
  assert.equal(planOutline(""), null);
  assert.equal(planOutline(null), null);
  // Long but with no structure: nothing to come back to.
  assert.equal(planOutline(Array.from({ length: 20 }, (_, i) => `const v${i} = ${i};`).join("\n")), null);
});

test("frame first: imports, signatures and closing lines; bodies afterwards", () => {
  const plan = planOutline(JS);
  assert.ok(plan);
  replay(JS, plan);

  const [frame, ...bodies] = plan;
  assert.equal(frame.kind, "frame");
  assert.equal(frame.anchor, -1);
  // Imports, the doc comment, both signatures with their closing braces, the export.
  // isSlug's one-line body is too small to come back for, so it stays with the frame.
  assert.deepEqual(frame.indices, [0, 1, 2, 3, 4, 8, 9, 10, 11, 12, 13, 14]);

  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].kind, "body");
  assert.deepEqual(bodies[0].indices, [5, 6, 7]);
  assert.equal(bodies[0].anchor, 4, "the body goes in under its signature line");
  assert.equal(bodies[0].label, "function slugify(text)");
});

test("indentation languages work the same way (Python)", () => {
  const py = [
    "import re",
    "from typing import Optional",
    "",
    "def slugify(text: Optional[str]) -> str:",
    "    \"\"\"Turn a title into a URL slug.\"\"\"",
    "    if not isinstance(text, str):",
    "        return \"\"",
    "    lowered = text.strip().lower()",
    "    return re.sub(r\"[^a-z0-9]+\", \"-\", lowered).strip(\"-\")",
    "",
    "def is_slug(value: str) -> bool:",
    "    return bool(re.fullmatch(r\"[a-z0-9-]+\", value))",
  ].join("\n");
  const plan = planOutline(py);
  assert.ok(plan);
  replay(py, plan);
  assert.deepEqual(plan[0].indices, [0, 1, 2, 3, 9, 10, 11]);
  assert.deepEqual(plan[1].indices, [4, 5, 6, 7, 8]);
  assert.equal(plan[1].label, "def slugify(text: Optional[str]) -> str");
});

test("a class is laid out member signatures first, then each method body", () => {
  const java = [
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
  const plan = planOutline(java);
  assert.ok(plan);
  replay(java, plan);

  // 1. file frame: package, import, doc comment, class line and its closing brace
  assert.deepEqual(plan[0].indices, [0, 1, 2, 3, 4, 5, 21]);
  // 2. class frame: constructor, doc comment, method signatures and their closing braces
  assert.equal(plan[1].kind, "frame");
  assert.equal(plan[1].depth, 1);
  assert.equal(plan[1].anchor, 5);
  assert.deepEqual(plan[1].indices, [6, 7, 8, 9, 10, 16, 17, 18, 19, 20]);
  // 3. the one body big enough to come back for
  assert.equal(plan[2].kind, "body");
  assert.deepEqual(plan[2].indices, [11, 12, 13, 14, 15]);
  assert.equal(plan[2].anchor, 10);
  assert.equal(plan[2].label, "public static String slugify(String text)");
});

test("a patch that starts with deeper lines still orders correctly", () => {
  // The first lines are more indented than the last: their body has no line above it in this block.
  const text = [
    "      const a = 1;",
    "      const b = 2;",
    "      const c = a + b;",
    "    }",
    "    function next() {",
    "      doSomething();",
    "      doSomethingElse();",
    "      return finish();",
    "    }",
    "    const done = true;",
  ].join("\n");
  const plan = planOutline(text);
  assert.ok(plan);
  replay(text, plan);
  const leading = plan.find((group) => group.indices[0] === 0);
  assert.equal(leading.anchor, -1, "goes in at the very start, ahead of the frame already typed");
});

test("every plan keeps the one-insertion invariant on varied input", () => {
  const samples = [
    JS,
    JS.replace(/^/gm, "\t"), // tab-indented
    "a {\n" + Array.from({ length: 30 }, (_, i) => `${" ".repeat(2 + (i % 5) * 2)}line${i};`).join("\n") + "\n}",
    Array.from({ length: 40 }, (_, i) => (i % 7 === 0 ? `function f${i}() {` : i % 7 === 6 ? "}" : `  step${i}();`)).join("\n"),
    "x:\n\n\n  a\n\n  b\n  c\n\n\n  d\ny:\n  e\n  f\n  g\nz",
  ];
  for (const text of samples) {
    const plan = planOutline(text);
    if (plan) replay(text, plan);
  }
});

test("indentOf counts tabs as four columns and ignores blank lines", () => {
  assert.equal(indentOf("x"), 0);
  assert.equal(indentOf("    x"), 4);
  assert.equal(indentOf("\tx"), 4);
  assert.equal(indentOf(""), -1);
  assert.equal(indentOf("   "), -1);
});
