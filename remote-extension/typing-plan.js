/*
 * Typing order for a block of code (no VS Code dependency, unit-testable).
 *
 * Code is rarely written top to bottom in one pass. The usual order is: lay
 * out the frame first — imports, declarations, the signatures of functions and
 * classes with their closing lines — then go back and write each body. This
 * module turns the final text of a block into that order.
 *
 * It works from indentation, so it needs no parser and behaves the same for
 * brace languages (JS, TS, Java, Kotlin, C#, C++, Go, Rust) and indentation
 * languages (Python): lines at the block's base indentation are the frame;
 * runs of deeper lines are bodies to fill in afterwards. Large bodies are
 * split the same way one level down (a class: member signatures first).
 *
 * The result only decides the ORDER lines are typed in. The caller always
 * ends with the exact intended text, whatever the order.
 */

const TAB_WIDTH = 4;
const MIN_LINES_TO_OUTLINE = 10; // shorter blocks are just typed straight through
const MIN_BODY_LINES = 3; // a body shorter than this stays inline with its frame
const MIN_LINES_TO_NEST = 8; // a body this long gets its own frame-then-fill pass
const MAX_DEPTH = 2;

/** Indentation width of a line in columns, or -1 for a blank line. */
function indentOf(line) {
  if (!line.trim()) return -1;
  let width = 0;
  for (const ch of line) {
    if (ch === " ") width += 1;
    else if (ch === "\t") width += TAB_WIDTH;
    else break;
  }
  return width;
}

/**
 * Split lines[lo, hi) into its frame and its bodies.
 * Returns { frame: number[], bodies: Array<[start, end)> } or null when the
 * range has no body worth deferring.
 */
function splitRange(lines, lo, hi) {
  // Effective indentation: the " * ..." and " */" lines of a block comment sit one
  // column in from its "/**", but they belong with it, not in a body of their own.
  const depthOf = new Array(hi - lo);
  let commentIndent = -1; // >= 0 while inside a multi-line /* ... */ comment
  for (let i = lo; i < hi; i++) {
    const trimmed = lines[i].trim();
    let indent = indentOf(lines[i]);
    if (commentIndent >= 0) {
      if (trimmed) indent = commentIndent; // a continuation line takes the opener's indentation
      if (trimmed.includes("*/")) commentIndent = -1;
    } else if (trimmed.startsWith("/*") && !trimmed.includes("*/")) {
      commentIndent = indent;
    }
    depthOf[i - lo] = indent;
  }
  const indentAt = (i) => depthOf[i - lo];

  let base = Infinity;
  for (let i = lo; i < hi; i++) {
    const indent = indentAt(i);
    if (indent >= 0 && indent < base) base = indent;
  }
  if (!Number.isFinite(base)) return null;

  // A blank line belongs to a body only when deeper lines sit on both sides of it.
  const deeper = (i) => indentAt(i) > base;
  const isBody = new Array(hi - lo).fill(false);
  for (let i = lo; i < hi; i++) {
    const indent = indentAt(i);
    if (indent > base) {
      isBody[i - lo] = true;
    } else if (indent < 0) {
      let prev = i - 1;
      while (prev >= lo && indentOf(lines[prev]) < 0) prev--;
      let next = i + 1;
      while (next < hi && indentOf(lines[next]) < 0) next++;
      isBody[i - lo] = prev >= lo && next < hi && deeper(prev) && deeper(next);
    }
  }

  const frame = [];
  const bodies = [];
  for (let i = lo; i < hi; ) {
    if (!isBody[i - lo]) {
      frame.push(i);
      i++;
      continue;
    }
    let end = i;
    while (end < hi && isBody[end - lo]) end++;
    let codeLines = 0;
    for (let k = i; k < end; k++) if (indentOf(lines[k]) >= 0) codeLines++;
    if (codeLines >= MIN_BODY_LINES) {
      bodies.push([i, end]);
    } else {
      for (let k = i; k < end; k++) frame.push(k); // too small to come back for
    }
    i = end;
  }
  if (!bodies.length) return null;
  return { frame, bodies };
}

function collect(lines, lo, hi, depth, anchor, out) {
  const split = depth <= MAX_DEPTH ? splitRange(lines, lo, hi) : null;
  const frameCode = split ? split.frame.filter((i) => indentOf(lines[i]) >= 0).length : 0;
  if (!split || frameCode === 0) {
    const indices = [];
    for (let i = lo; i < hi; i++) indices.push(i);
    out.push({ kind: depth === 0 ? "frame" : "body", depth, anchor, indices });
    return;
  }
  out.push({ kind: "frame", depth, anchor, indices: split.frame });
  for (const [start, end] of split.bodies) {
    // A body goes in right after the line above it, which its frame has already typed.
    const bodyAnchor = start > lo ? start - 1 : anchor;
    if (end - start >= MIN_LINES_TO_NEST && depth < MAX_DEPTH) {
      collect(lines, start, end, depth + 1, bodyAnchor, out);
    } else {
      const indices = [];
      for (let i = start; i < end; i++) indices.push(i);
      out.push({ kind: "body", depth: depth + 1, anchor: bodyAnchor, indices });
    }
  }
}

/** A short name for what a body belongs to: the line it hangs under, trimmed. */
function labelFor(lines, group) {
  if (group.anchor < 0) return "";
  return lines[group.anchor].trim().replace(/\s*[{(:]\s*$/, "").slice(0, 80);
}

/**
 * Plan the typing order for `text`.
 *
 * Returns null when the block should simply be typed top to bottom (too short,
 * or no structure to speak of). Otherwise returns an ordered list of groups:
 *
 *   { kind: "frame" | "body", depth, anchor, indices, label }
 *
 * `indices` are line numbers of the final text, ascending; the group is typed
 * as those lines joined together. `anchor` is the final-text line the group is
 * inserted after (already typed by an earlier group), or -1 for "at the start".
 * Invariant: when a group is typed, none of the lines between its anchor and
 * its last index exist yet, so the lines can go in as one continuous insertion.
 */
function planOutline(text) {
  const lines = String(text == null ? "" : text).split("\n");
  if (lines.length < MIN_LINES_TO_OUTLINE) return null;
  const top = splitRange(lines, 0, lines.length);
  if (!top) return null;
  if (top.frame.filter((i) => indentOf(lines[i]) >= 0).length < 2) return null; // no frame to speak of

  const groups = [];
  collect(lines, 0, lines.length, 0, -1, groups);
  if (groups.length < 2) return null;
  for (const group of groups) group.label = labelFor(lines, group);
  return groups;
}

module.exports = { planOutline, indentOf, splitRange };
