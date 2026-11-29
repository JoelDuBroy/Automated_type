const test = require("node:test");
const assert = require("node:assert/strict");

const { planPath } = require("../human-input.js");

function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const total = (path) => path.reduce((sum, point) => sum + point.delay, 0);
const stepLengths = (from, path) => {
  const out = [];
  let prev = from;
  for (const point of path) {
    out.push(Math.hypot(point.x - prev.x, point.y - prev.y));
    prev = point;
  }
  return out;
};

test("the path always ends exactly on the target with whole-pixel points", () => {
  for (let seed = 1; seed <= 200; seed++) {
    const rng = seeded(seed);
    const from = { x: Math.round(rng() * 1900), y: Math.round(rng() * 1000) };
    const to = { x: Math.round(rng() * 1900), y: Math.round(rng() * 1000) };
    const path = planPath(from, to, { rng });
    const last = path[path.length - 1];
    assert.deepEqual({ x: last.x, y: last.y }, to, `seed ${seed}`);
    for (const point of path) {
      assert.ok(Number.isInteger(point.x) && Number.isInteger(point.y) && Number.isInteger(point.delay));
      assert.ok(point.delay >= 0);
    }
  }
});

test("a zero-length move is a single point with no waiting", () => {
  assert.deepEqual(planPath({ x: 40, y: 40 }, { x: 40, y: 40 }), [{ x: 40, y: 40, delay: 0 }]);
  assert.deepEqual(planPath({ x: 40.2, y: 40 }, { x: 41, y: 40 }), [{ x: 41, y: 40, delay: 0 }]);
});

test("movement is continuous: no single step jumps a large part of the distance", () => {
  for (let seed = 1; seed <= 100; seed++) {
    const from = { x: 100, y: 800 };
    const to = { x: 1500, y: 200 };
    const path = planPath(from, to, { rng: seeded(seed), overshoot: false });
    const dist = Math.hypot(to.x - from.x, to.y - from.y);
    const longest = Math.max(...stepLengths(from, path));
    assert.ok(longest < dist * 0.08, `seed ${seed}: longest step ${longest} of ${dist}`);
    assert.ok(path.length >= 20, `seed ${seed}: ${path.length} points`);
  }
});

test("speed eases in and out: the ends are slower than the middle", () => {
  for (let seed = 1; seed <= 50; seed++) {
    const from = { x: 0, y: 0 };
    const path = planPath(from, { x: 1200, y: 300 }, { rng: seeded(seed), overshoot: false });
    const steps = stepLengths(from, path);
    const tenth = Math.max(2, Math.floor(steps.length / 10));
    const avg = (values) => values.reduce((s, v) => s + v, 0) / values.length;
    const start = avg(steps.slice(0, tenth));
    const end = avg(steps.slice(-tenth));
    const middle = avg(steps.slice(Math.floor(steps.length * 0.3), Math.floor(steps.length * 0.6)));
    assert.ok(middle > start * 2, `seed ${seed}: start ${start} middle ${middle}`);
    assert.ok(middle > end * 2, `seed ${seed}: end ${end} middle ${middle}`);
  }
});

test("the route is an arc, not a straight line, and differs between runs", () => {
  const from = { x: 0, y: 0 };
  const to = { x: 1000, y: 0 };
  const deviations = [];
  for (let seed = 1; seed <= 40; seed++) {
    const path = planPath(from, to, { rng: seeded(seed), overshoot: false });
    const maxOff = Math.max(...path.map((point) => Math.abs(point.y)));
    assert.ok(maxOff >= 5 && maxOff <= 120, `seed ${seed}: off-line by ${maxOff}`);
    deviations.push(path[Math.floor(path.length / 2)].y);
  }
  assert.ok(new Set(deviations).size > 15, "different runs take different routes");
  assert.ok(deviations.some((y) => y > 0) && deviations.some((y) => y < 0), "arcs bend both ways");
});

test("duration grows with distance but far less than proportionally", () => {
  const avgDuration = (distance) => {
    let sum = 0;
    for (let seed = 1; seed <= 60; seed++) {
      sum += total(planPath({ x: 0, y: 0 }, { x: distance, y: 0 }, { rng: seeded(seed), overshoot: false }));
    }
    return sum / 60;
  };
  const short = avgDuration(60);
  const long = avgDuration(1200);
  assert.ok(short > 180 && short < 480, `short=${short}`);
  assert.ok(long > 600 && long < 1100, `long=${long}`);
  assert.ok(long > short * 1.6 && long < short * 5, `short=${short} long=${long}`); // 20x the distance
});

test("the speed option scales duration", () => {
  const run = (speed) => total(planPath({ x: 0, y: 0 }, { x: 900, y: 400 }, { rng: seeded(11), overshoot: false, speed }));
  const normal = run(1);
  assert.ok(Math.abs(run(2) / normal - 0.5) < 0.08, `x2=${run(2)} normal=${normal}`);
  assert.ok(Math.abs(run(0.5) / normal - 2) < 0.25, `x0.5=${run(0.5)} normal=${normal}`);
  // Out-of-range values are clamped rather than producing a zero or endless move.
  assert.ok(run(1000) > 50);
  assert.ok(run(0) === normal);
});

test("long moves sometimes overshoot and settle back; short ones never do", () => {
  const from = { x: 0, y: 500 };
  const to = { x: 1400, y: 500 };
  let overshoots = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const path = planPath(from, to, { rng: seeded(seed) });
    const furthest = Math.max(...path.map((point) => point.x));
    if (furthest > to.x + 2) overshoots++;
    assert.ok(furthest <= to.x + 22, `seed ${seed}: overshoot of ${furthest - to.x}px`);
    assert.equal(path[path.length - 1].x, to.x);
  }
  assert.ok(overshoots > 30 && overshoots < 110, `overshoots=${overshoots}`); // about 22%

  for (let seed = 1; seed <= 100; seed++) {
    const path = planPath({ x: 0, y: 0 }, { x: 200, y: 0 }, { rng: seeded(seed) });
    assert.ok(Math.max(...path.map((point) => point.x)) <= 201, `seed ${seed}`);
  }
});

test("a coarser interval yields fewer points for the same movement", () => {
  const fine = planPath({ x: 0, y: 0 }, { x: 800, y: 600 }, { rng: seeded(12), overshoot: false, interval: 8 });
  const coarse = planPath({ x: 0, y: 0 }, { x: 800, y: 600 }, { rng: seeded(12), overshoot: false, interval: 16 });
  assert.ok(coarse.length < fine.length * 0.7, `fine=${fine.length} coarse=${coarse.length}`);
});
