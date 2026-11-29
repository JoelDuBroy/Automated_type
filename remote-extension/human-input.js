/*
 * Real OS mouse input on the friend's computer.
 *
 * Backends:
 *   Windows -> hidden PowerShell process calling user32.dll (SetCursorPos,
 *              mouse_event, GetWindowRect, SetForegroundWindow)
 *   Linux   -> xdotool (X11): mousemove, click, wheel buttons 4/5,
 *              getwindowgeometry, windowactivate
 *
 * This moves the ACTUAL desktop cursor, not a painted fake cursor in VS Code.
 * On Linux, install the dependency with:
 *     sudo apt-get install -y xdotool
 *
 * If no supported backend is available, the extension continues with VS Code
 * API edits only and emits human.input.unavailable.
 */

const { spawn, execFile } = require("child_process");
const { promisify } = require("util");

const execFileAsync = promisify(execFile);

const PS_SCRIPT = String.raw`
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class RTNativeInput {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr handle, out RECT rect);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr handle);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr handle, int command);
  [StructLayout(LayoutKind.Sequential)] public struct RECT {
    public int Left; public int Top; public int Right; public int Bottom;
  }
}
"@

function Get-CodeWindow {
  $p = Get-Process -Name Code -ErrorAction SilentlyContinue |
       Where-Object { $_.MainWindowHandle -ne 0 } |
       Select-Object -First 1
  if ($null -eq $p) { return [IntPtr]::Zero }
  return $p.MainWindowHandle
}

while (($line = [Console]::In.ReadLine()) -ne $null) {
  $parts = $line -split ' '
  $op = $parts[0]

  if ($op -eq 'MOVE') {
    $tx = [int]$parts[1]; $ty = [int]$parts[2]
    $steps = [Math]::Max(1, [int]$parts[3]); $delay = [Math]::Max(0, [int]$parts[4])
    $cur = [System.Windows.Forms.Cursor]::Position
    $dx = $tx - $cur.X; $dy = $ty - $cur.Y
    for ($i = 1; $i -le $steps; $i++) {
      $nx = [int]($cur.X + $dx * $i / $steps)
      $ny = [int]($cur.Y + $dy * $i / $steps)
      [RTNativeInput]::SetCursorPos($nx, $ny) | Out-Null
      if ($delay -gt 0) { Start-Sleep -Milliseconds $delay }
    }
  }
  elseif ($op -eq 'PATH') {
    # "x,y,delayMs;x,y,delayMs;..." planned in Node. Delays are scheduled against a
    # stopwatch so timer granularity does not accumulate into a slower movement.
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $due = 0
    foreach ($seg in ($parts[1] -split ';')) {
      $v = $seg -split ','
      if ($v.Length -lt 3) { continue }
      [RTNativeInput]::SetCursorPos([int]$v[0], [int]$v[1]) | Out-Null
      $due += [int]$v[2]
      $wait = $due - $sw.ElapsedMilliseconds
      if ($wait -gt 0) { Start-Sleep -Milliseconds $wait }
    }
  }
  elseif ($op -eq 'CLICK') {
    [RTNativeInput]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds (25 + (Get-Random -Minimum 5 -Maximum 55))
    [RTNativeInput]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
  }
  elseif ($op -eq 'RCLICK') {
    [RTNativeInput]::mouse_event(0x0008, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds (30 + (Get-Random -Minimum 5 -Maximum 60))
    [RTNativeInput]::mouse_event(0x0010, 0, 0, 0, [UIntPtr]::Zero)
  }
  elseif ($op -eq 'TEXT') {
    # Base64 (UTF-8) of text already escaped for SendKeys; lets spaces and symbols through the line protocol.
    $t = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($parts[1]))
    [System.Windows.Forms.SendKeys]::SendWait($t)
  }
  elseif ($op -eq 'KEY') {
    $k = $parts[1]
    [System.Windows.Forms.SendKeys]::SendWait($k)
  }
  elseif ($op -eq 'SCROLL') {
    $v = [int]$parts[1]
    $u = [BitConverter]::ToUInt32([BitConverter]::GetBytes($v), 0)
    [RTNativeInput]::mouse_event(0x0800, 0, 0, $u, [UIntPtr]::Zero)
  }
  elseif ($op -eq 'WINRECT') {
    $h = Get-CodeWindow
    if ($h -eq [IntPtr]::Zero) {
      [Console]::Out.WriteLine("RECT 0 0 0 0")
    } else {
      $r = [RTNativeInput+RECT]::new()
      [RTNativeInput]::GetWindowRect($h, [ref]$r) | Out-Null
      [Console]::Out.WriteLine("RECT $($r.Left) $($r.Top) $($r.Right) $($r.Bottom)")
    }
  }
  elseif ($op -eq 'FOCUS') {
    $h = Get-CodeWindow
    if ($h -ne [IntPtr]::Zero) {
      [RTNativeInput]::ShowWindow($h, 9) | Out-Null
      [RTNativeInput]::SetForegroundWindow($h) | Out-Null
    }
  }
  elseif ($op -eq 'POS') {
    $c = [System.Windows.Forms.Cursor]::Position
    [Console]::Out.WriteLine("POS $($c.X) $($c.Y)")
  }
  elseif ($op -eq 'CAPS') {
    [Console]::Out.WriteLine("CAPS $([Console]::CapsLock)")
  }

  [Console]::Out.WriteLine("ok")
  [Console]::Out.Flush()
}
`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/**
 * Plan a cursor movement from `from` to `to` as a list of { x, y, delay }
 * points (delay = ms to wait after reaching that point).
 *
 *   - The route is a gentle cubic Bézier arc, not a straight line.
 *   - Speed follows a minimum-jerk profile: slow start, fast middle, and a
 *     slightly longer slow approach to the target.
 *   - Duration grows with the logarithm of distance (Fitts's law), so short
 *     hops are quick and long sweeps take proportionally less time per pixel.
 *   - Long moves sometimes overshoot by a few pixels and settle back.
 *   - A sub-pixel wobble keeps consecutive moves from tracing identical paths.
 *
 * Options: speed (multiplier, default 1), interval (ms between points),
 * duration (ms, overrides the distance-based estimate), overshoot (false to
 * disable), rng (for deterministic tests).
 */
function planPath(from, to, options = {}) {
  const rng = options.rng || Math.random;
  const interval = Math.max(4, Number(options.interval) || 12);
  const speed = clamp(Number(options.speed) || 1, 0.2, 5);
  const fx = Math.round(from.x);
  const fy = Math.round(from.y);
  const tx = Math.round(to.x);
  const ty = Math.round(to.y);
  const dx = tx - fx;
  const dy = ty - fy;
  const dist = Math.hypot(dx, dy);
  if (dist < 1.5) return [{ x: tx, y: ty, delay: 0 }];

  if (options.overshoot !== false && dist > 320 && rng() < 0.22) {
    const extra = 5 + rng() * 11;
    const over = {
      x: Math.round(tx + (dx / dist) * extra + (rng() - 0.5) * 6),
      y: Math.round(ty + (dy / dist) * extra + (rng() - 0.5) * 6),
    };
    const sweep = planPath(from, over, Object.assign({}, options, { overshoot: false }));
    sweep[sweep.length - 1].delay += Math.round(40 + rng() * 90); // settle before correcting
    const correction = planPath(over, to, Object.assign({}, options, {
      overshoot: false,
      duration: (90 + rng() * 90) / speed,
    }));
    return sweep.concat(correction);
  }

  const duration = Number(options.duration)
    || ((95 + 105 * Math.log2(dist / 18 + 1)) * (0.85 + rng() * 0.4)) / speed;
  const steps = clamp(Math.round(duration / interval), 3, 110);
  const stepDelay = duration / steps;

  // Control points pushed off the straight line, both to the same side, to form an arc.
  const nx = -dy / dist;
  const ny = dx / dist;
  const bend = Math.min(90, dist * (0.03 + rng() * 0.11)) * (rng() < 0.5 ? -1 : 1);
  const bend2 = bend * (0.35 + rng() * 0.75);
  const a1 = 0.22 + rng() * 0.16;
  const a2 = 0.62 + rng() * 0.18;
  const c1x = fx + dx * a1 + nx * bend;
  const c1y = fy + dy * a1 + ny * bend;
  const c2x = fx + dx * a2 + nx * bend2;
  const c2y = fy + dy * a2 + ny * bend2;
  const skew = 0.82 + rng() * 0.16; // below 1: peak speed comes early, the approach is longer

  const points = [];
  let wobbleX = 0;
  let wobbleY = 0;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const u = Math.pow(t, skew);
    const s = u * u * u * (10 - 15 * u + 6 * u * u); // minimum-jerk easing
    const m = 1 - s;
    let x = m * m * m * fx + 3 * m * m * s * c1x + 3 * m * s * s * c2x + s * s * s * tx;
    let y = m * m * m * fy + 3 * m * m * s * c1y + 3 * m * s * s * c2y + s * s * s * ty;
    if (i < steps) {
      wobbleX = wobbleX * 0.7 + (rng() - 0.5) * 0.9;
      wobbleY = wobbleY * 0.7 + (rng() - 0.5) * 0.9;
      const fade = Math.sin(Math.PI * t); // none at either end
      x += wobbleX * fade;
      y += wobbleY * fade;
    }
    const px = i === steps ? tx : Math.round(x);
    const py = i === steps ? ty : Math.round(y);
    const delay = Math.max(1, Math.round(stepDelay * (0.85 + rng() * 0.3)));
    const last = points[points.length - 1];
    if (last && last.x === px && last.y === py) last.delay += delay; // same pixel: just wait longer
    else points.push({ x: px, y: py, delay });
  }
  return points;
}

class HumanInput {
  constructor() {
    this.enabled = false;
    this.backend = null; // "windows" or "linux"
    this.proc = null;
    this.buffer = "";
    this.pending = [];
    this.rectCache = null;
    this.lastPos = { x: 0, y: 0 };
  }

  /* ---------------- lifecycle ---------------- */

  async start() {
    if (this.enabled) return true;
    if (process.platform === "win32") return this.#startWindows();
    if (process.platform === "linux") return this.#startLinux();
    return false;
  }

  async #startWindows() {
    if (this.proc && !this.proc.killed) return true;

    // The helper script is passed whole (UTF-16LE base64, as -EncodedCommand expects)
    // so PowerShell parses it as one script; stdin then carries one command per line.
    const encodedScript = Buffer.from(PS_SCRIPT, "utf16le").toString("base64");
    this.proc = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodedScript], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    this.buffer = "";
    this.pending = [];
    this.rectCache = null;

    this.proc.stdout.on("data", (chunk) => {
      this.buffer += chunk.toString();
      const lines = this.buffer.split(/\r?\n/);
      this.buffer = lines.pop() || "";
      for (const raw of lines) {
        const line = raw.trim();
        const current = this.pending[0];
        if (!current) continue;
        if (line === "ok") {
          clearTimeout(current.timer);
          this.pending.shift();
          current.resolve(current.lines);
        } else if (line) {
          current.lines.push(line);
        }
      }
    });

    this.proc.stderr.on("data", () => { /* ignore PowerShell warnings */ });

    this.proc.on("exit", () => {
      this.proc = null;
      this.enabled = false;
      for (const item of this.pending) {
        clearTimeout(item.timer);
        item.reject(new Error("human input helper exited"));
      }
      this.pending = [];
    });

    this.proc.stdin.on("error", () => { /* helper exited; handled by the exit event */ });
    this.proc.on("error", () => { /* powershell.exe missing: the POS request below times out */ });

    try {
      // The first answer waits for PowerShell to start and compile the user32 bindings.
      await this.request("POS", 30000);
      this.backend = "windows";
      this.enabled = true;
      return true;
    } catch (_) {
      this.enabled = false;
      // Do not leave a helper that never answered running in the background.
      if (this.proc) {
        try { this.proc.kill(); } catch (_) { /* already gone */ }
      }
      return false;
    }
  }

  async #startLinux() {
    try {
      await execFileAsync("sh", ["-c", "command -v xdotool"]);
      const lines = await this.x("getmouselocation", "--shell");
      const match = lines.match(/^X=(\d+)/m);
      if (match) this.lastPos = { x: Number(match[1]), y: Number((lines.match(/^Y=(\d+)/m) || [0, 0])[1]) };
      this.backend = "linux";
      this.enabled = true;
      return true;
    } catch (_) {
      this.enabled = false;
      this.backend = null;
      return false;
    }
  }

  async x(...args) {
    const result = await execFileAsync("xdotool", args.map(String), {
      timeout: 4000,
      env: process.env,
    });
    return result.stdout || "";
  }

  /* ---------------- windows transport ---------------- */

  request(command, timeoutMs = 5000) {
    if (!this.proc) return Promise.reject(new Error("human input helper is not running"));
    return new Promise((resolve, reject) => {
      const item = { lines: [], resolve, reject };
      item.timer = setTimeout(() => {
        const index = this.pending.indexOf(item);
        if (index >= 0) this.pending.splice(index, 1);
        reject(new Error(`human input timeout: ${command}`));
      }, timeoutMs);
      this.pending.push(item);
      this.proc.stdin.write(`${command}\n`);
    });
  }

  /* ---------------- shared public API ---------------- */

  async focus() {
    if (!this.enabled) return;
    if (this.backend === "linux") {
      const id = await this.#codeWindowLinux();
      if (id) await this.x("windowactivate", "--sync", id);
      return;
    }
    await this.request("FOCUS");
  }

  /** Where the cursor is right now (the user may have moved it since our last move). */
  async position() {
    try {
      if (this.backend === "linux") {
        const out = await this.x("getmouselocation", "--shell");
        const mx = out.match(/^X=(-?\d+)/m);
        const my = out.match(/^Y=(-?\d+)/m);
        if (mx && my) this.lastPos = { x: Number(mx[1]), y: Number(my[1]) };
      } else {
        const lines = await this.request("POS");
        const parts = (lines.find((line) => line.startsWith("POS ")) || "").split(/\s+/);
        if (parts.length >= 3 && Number.isFinite(Number(parts[1])) && Number.isFinite(Number(parts[2]))) {
          this.lastPos = { x: Number(parts[1]), y: Number(parts[2]) };
        }
      }
    } catch (_) { /* fall back to the last known position */ }
    return this.lastPos;
  }

  /**
   * Glide the cursor to (x, y) along a curved, eased path (see planPath).
   * options.speed scales how fast the movement is (1 = default).
   */
  async moveTo(x, y, options = {}) {
    if (!this.enabled) return;
    const target = { x: Math.round(x), y: Math.round(y) };
    const from = await this.position();
    const path = planPath(from, target, {
      speed: options.speed,
      // Windows timers tick at roughly 16ms; planning finer steps there only adds lag.
      interval: this.backend === "windows" ? 16 : 12,
    });
    const total = path.reduce((sum, point) => sum + point.delay, 0);

    if (this.backend === "linux") {
      // One xdotool process for the whole movement avoids one spawn per point.
      const args = [];
      for (const point of path) {
        args.push("mousemove", String(point.x), String(point.y));
        if (point.delay) args.push("sleep", (point.delay / 1000).toFixed(3));
      }
      await this.x(...args);
    } else {
      const encoded = path.map((point) => `${point.x},${point.y},${point.delay}`).join(";");
      await this.request(`PATH ${encoded}`, total + 4000);
    }
    this.lastPos = target;
  }

  async click() {
    if (!this.enabled) return;
    if (this.backend === "linux") {
      await this.x("click", "1");
      return;
    }
    await this.request("CLICK");
  }

  async clickRight() {
    if (!this.enabled) return;
    if (this.backend === "linux") {
      await this.x("click", "3");
      return;
    }
    await this.request("RCLICK");
  }

  /** Press a key. Linux: xdotool key name (Return, Escape). Windows: SendKeys ({ENTER}, {ESC}). */
  async key(name) {
    if (!this.enabled) return;
    if (this.backend === "linux") {
      await this.x("key", String(name));
      return;
    }
    const map = {
      Return: "{ENTER}",
      Enter: "{ENTER}",
      Escape: "{ESC}",
      Esc: "{ESC}",
    };
    await this.request(`KEY ${map[name] || name}`);
  }

  /**
   * Press the keys for one character as real OS keyboard input, so it reaches
   * whatever has keyboard focus — including boxes the editor's "type" command
   * cannot reach, such as the Explorer's new-file name field.
   */
  async typeChar(ch) {
    if (!this.enabled || !ch) return;
    if (this.backend === "linux") {
      // --clearmodifiers: a Shift or Ctrl that happens to be held does not change what is typed.
      await this.x("type", "--clearmodifiers", "--delay", "0", "--", String(ch));
      return;
    }
    // SendKeys treats + ^ % ~ ( ) { } [ ] as commands; braces make them literal.
    const escaped = String(ch).replace(/[+^%~(){}[\]]/g, (c) => `{${c}}`);
    await this.request(`TEXT ${Buffer.from(escaped, "utf8").toString("base64")}`);
  }

  /**
   * Whether Caps Lock is on: true, false, or null when it cannot be told.
   * OS-level typing is affected by it — with Caps Lock on, "main.py" arrives as "MAIN.PY".
   */
  async capsLock() {
    if (!this.enabled) return null;
    try {
      if (this.backend === "linux") {
        const { stdout } = await execFileAsync("xset", ["q"], { timeout: 3000, env: process.env });
        const match = String(stdout).match(/Caps Lock:\s*(on|off)/i);
        return match ? match[1].toLowerCase() === "on" : null;
      }
      const lines = await this.request("CAPS");
      const line = lines.find((entry) => entry.startsWith("CAPS ")) || "";
      return /true/i.test(line) ? true : /false/i.test(line) ? false : null;
    } catch (_) {
      return null;
    }
  }

  /** Press the Caps Lock key once (toggles it). */
  async toggleCapsLock() {
    if (!this.enabled) return;
    if (this.backend === "linux") await this.x("key", "Caps_Lock");
    else await this.request("KEY {CAPSLOCK}");
  }

  async scroll(clicks, options = {}) {
    if (!this.enabled) return;
    const count = Math.max(1, Math.min(20, Math.abs(Math.round(clicks))));

    if (this.backend === "linux") {
      // X11: button 4 = wheel up, button 5 = wheel down.
      const button = clicks >= 0 ? "5" : "4";
      const delay = options.delay || 45 + Math.round(Math.random() * 70);
      await this.x("click", "--repeat", String(count), "--delay", String(delay), button);
      return;
    }

    const direction = clicks >= 0 ? 120 : -120;
    for (let i = 0; i < count; i++) {
      await this.request(`SCROLL ${direction}`);
      await sleep(options.delay || 45 + Math.round(Math.random() * 70));
    }
  }

  /** VS Code window rectangle. Pass { fresh: true } to re-measure instead of using the cache. */
  async windowRect(options = {}) {
    if (!this.enabled) return null;
    if (options.fresh) this.rectCache = null;
    if (this.rectCache) return this.rectCache;

    if (this.backend === "linux") {
      const id = await this.#codeWindowLinux();
      if (!id) return null;
      const geometry = await this.x("getwindowgeometry", "--shell", id);
      const value = (key) => {
        const match = geometry.match(new RegExp(`^${key}=(\\d+)`, "m"));
        return match ? Number(match[1]) : 0;
      };
      const left = value("X");
      const top = value("Y");
      const rect = {
        left,
        top,
        right: left + value("WIDTH"),
        bottom: top + value("HEIGHT"),
      };
      // An empty rectangle means the window was not found; never aim clicks at it.
      if (!(rect.right > rect.left && rect.bottom > rect.top)) return null;
      this.rectCache = rect;
      return rect;
    }

    const lines = await this.request("WINRECT");
    const parts = (lines[0] || "").split(/\s+/);
    if (parts[0] !== "RECT") return null;
    const rect = {
      left: Number(parts[1]),
      top: Number(parts[2]),
      right: Number(parts[3]),
      bottom: Number(parts[4]),
    };
    // "RECT 0 0 0 0" means no VS Code window was found; never aim clicks at it.
    if (!(rect.right > rect.left && rect.bottom > rect.top)) return null;
    this.rectCache = rect;
    return rect;
  }

  async #codeWindowLinux() {
    let output = "";
    for (const selector of [
      ["search", "--onlyvisible", "--class", "code"],
      ["search", "--onlyvisible", "--name", "Visual Studio Code"],
    ]) {
      try {
        output = await this.x(...selector);
        if (output.trim()) break;
      } catch (_) { /* try next selector */ }
    }
    const ids = output.trim().split(/\s+/).filter(Boolean);
    for (const id of ids) {
      try {
        const geometry = await this.x("getwindowgeometry", "--shell", id);
        if (/^WIDTH=\d+/m.test(geometry)) return id;
      } catch (_) { /* try next window */ }
    }
    return ids[0] || null;
  }

  stop() {
    if (this.proc) {
      try { this.proc.kill(); } catch (_) { /* already gone */ }
      this.proc = null;
    }
    this.enabled = false;
    this.backend = null;
    this.rectCache = null;
  }
}

module.exports = HumanInput;
module.exports.planPath = planPath;
