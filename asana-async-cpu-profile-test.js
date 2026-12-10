'use strict';

// Tests the V8 patch that appends awaiting async functions to CPU profiler samples
// (--asana-cpu-profiler-async-frames, deps/v8/src/profiler/asana-async-frames-inl.h).
//
//   node asana-async-cpu-profile-test.js            correctness checks
//   node asana-async-cpu-profile-test.js --soak 60  plus a 60 second crash soak
//
// Each scenario burns CPU inside a resumed async function and compares the profiled
// stacks with Error.stack captured at the same point, which V8 builds with the same
// async-chain logic. Exits non-zero if any check fails.
//
// Some scenarios burn in a helper (t_spin) and some in the resumed function's own optimized
// code: the profiler stores the innermost frame differently in the two cases, and the patch
// has to find the resumed function in both.

const assert = require('assert');
const v8 = require('v8');
const { Worker, isMainThread, parentPort } = require('worker_threads');

const FLAG = 'asana-cpu-profiler-async-frames';
const SAMPLE_INTERVAL_MS = 0.1;
const SPIN_MS = 150;
const MIN_MATCHING_FRACTION = 0.9;
const MIN_SAMPLES = 50;
const MAX_RUNS = 10;
// TickSample::kMaxFramesCount.
const MAX_SAMPLE_FRAMES = 255;
const MICROTASK_RUNNERS = ['processTicksAndRejections', 'runMicrotasks'];

let expectedStack = null;

function setAsyncFrames(enabled) {
  v8.setFlagsFromString(enabled ? `--${FLAG}` : `--no-${FLAG}`);
}

function burn(ms) {
  const end = performance.now() + ms;
  let x = 0;
  while (performance.now() < end) {
    for (let i = 0; i < 1000; i++) x += Math.sqrt(i + x) % 7;
  }
  return x;
}

function captureExpectedStack() {
  expectedStack ??= new Error().stack;
}

function t_spin(ms = SPIN_MS) {
  captureExpectedStack();
  return burn(ms);
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Started from a nextTick callback, a chain resumes inside processTicksAndRejections.
const fromNextTick = (run) => () => new Promise((resolve) => process.nextTick(() => resolve(run())));

async function t_a1() {
  await t_a2();
}
async function t_a2() {
  await t_a3();
}
async function t_a3() {
  await null;
  t_spin();
}

async function t_b1() {
  await t_b2();
}
async function t_b2() {
  await null;
  t_b3_sync();
}
function t_b3_sync() {
  t_spin();
}

async function t_c1() {
  await Promise.all([t_c2(), t_noop()]);
}
async function t_c2() {
  await null;
  t_spin();
}

async function t_d1() {
  await Promise.allSettled([t_noop(), t_d2()]);
}
async function t_d2() {
  await null;
  t_spin();
}

async function t_e1() {
  await Promise.any([t_e2()]);
}
async function t_e2() {
  await null;
  t_spin();
}

async function t_f1() {
  await t_f2().then(t_f_callback);
}
async function t_f2() {
  await null;
  return 1;
}
function t_f_callback() {
  t_spin();
}

async function t_g1() {
  for await (const _ of t_g_generator()) { /* drain */ }
}
async function* t_g_generator() {
  await null;
  t_spin();
  yield 1;
}

async function t_h1() {
  const pending = t_h2();
  await t_noop();
  await pending;
}
async function t_h2() {
  await sleep(5);
  t_spin();
}

async function t_r(depth) {
  await null;
  if (depth > 0) return await t_r(depth - 1);
  t_spin();
}

async function t_q1() {
  await t_q('outer');
}
async function t_q(mode) {
  if (mode === 'inner') return t_spin();
  await null;
  await t_q('inner');
}

async function t_deep(depth) {
  if (depth > 0) return await t_deep(depth - 1);
  await null;
  t_spin();
}

// The loops are inline rather than in a helper so the resumed function itself is the innermost,
// optimized frame. V8 can't symbolize samples in optimized code compiled before the current
// profile started (also in stock Node), so each run compiles fresh copies.
let hotCopies = 0;
function hotFunctions() {
  const hotLoop = `
    captureExpectedStack();
    const end = performance.now() + SPIN_MS;
    let x = 0;
    while (performance.now() < end) {
      for (let i = 0; i < 100_000; i++) x = (x * 31 + i) | 0;
    }
    return x;`;
  return new Function('captureExpectedStack', 'tick', 'SPIN_MS', `// copy ${hotCopies++}
    async function t_k1() {
      await t_k2();
    }
    async function t_k2() {
      await null;${hotLoop}
    }
    // Resolved by an immediate, so the callback runs from the microtask queue with no JS below it.
    async function t_l1() {
      await tick().then(t_l_callback);
    }
    function t_l_callback() {${hotLoop}
    }
    return { t_k1, t_l1 };`)(captureExpectedStack, tick, SPIN_MS);
}
// Called without a receiver so Error.stack doesn't name them Object.t_k1.
const t_k1 = () => (0, hotFunctions().t_k1)();
const t_l1 = () => (0, hotFunctions().t_l1)();

async function t_m1() {
  await t_m2().then(t_m_callback.bind(null));
}
async function t_m2() {
  await null;
}
function t_m_callback() {
  t_spin();
}

// Two awaiters on one promise end the async chain, in Error.stack and in samples.
async function t_o1() {
  const shared = t_o2();
  await Promise.all([t_o_wait(shared), t_o_wait(shared)]);
}
async function t_o_wait(promise) {
  await promise;
}
async function t_o2() {
  await null;
  t_spin();
}

// The resumed t_z calls itself again under 300 other frames, so the sample's 255 frames hold
// only the inner t_z and must not be truncated there.
async function t_z1() {
  await t_z(true);
}
async function t_z(resumed) {
  if (!resumed) return t_spin();
  await null;
  return t_y(300);
}
function t_y(depth) {
  return depth > 0 ? t_y(depth - 1) : t_z(false);
}

// t_p2 returns t_p3's promise rather than awaiting it, so t_p2's promise is resolved with a promise.
async function t_p1() {
  await t_p2();
}
async function t_p2() {
  return t_p3();
}
async function t_p3() {
  await null;
  t_spin();
}

async function t_race1() {
  await Promise.race([t_race2()]);
}
async function t_race2() {
  await null;
  t_spin();
}

// Resumed through the await's reject closure.
async function t_rj1() {
  await t_rj2();
}
async function t_rj2() {
  try {
    await Promise.reject(new Error('expected'));
  } catch {
    t_spin();
  }
}

// The thenable's then runs from a PromiseResolveThenableJob.
async function t_th1() {
  await t_th2();
}
async function t_th2() {
  await { then: function t_then(resolve) { t_spin(); resolve(); } };
}

// The second next() is queued while the generator runs, and resumes it later.
async function t_ag1() {
  const generator = t_ag_generator();
  const first = generator.next();
  const second = generator.next();
  await first;
  await second;
}
async function* t_ag_generator() {
  yield 1;
  t_spin();
  yield 2;
}

// A subclass's then stores a capability, not a promise, in the reaction.
class AsanaPromise extends Promise {}
async function t_sub1() {
  await t_sub2().then(function t_sub_callback() { t_spin(); });
}
function t_sub2() {
  return new AsanaPromise((resolve) => setImmediate(resolve));
}

// The resumed function is also the reaction's handler, so its recursive calls look like calls
// from the handler.
async function t_rec1() {
  await tick().then(function t_rec(n = 3) {
    return n > 0 ? t_rec(n - 1) : t_spin();
  });
}
async function t_threc1() {
  await { then: function t_threc(resolve, reject, n = 3) {
    if (n > 0) return t_threc(resolve, reject, n - 1);
    t_spin();
    resolve();
  } };
}

// JSON.stringify calls toJSON from C++, so the inner call is below an exit frame, like the
// resumed call is below the microtask runner's.
async function t_nat1() {
  await t_nat('outer');
}
async function t_nat(key) {
  if (key === '') return t_spin();
  await null;
  JSON.stringify({ toJSON: t_nat });
}
async function t_natcb1() {
  await tick().then(function t_natcb(key) {
    if (key === '') return t_spin();
    JSON.stringify({ toJSON: t_natcb });
  });
}

// A Proxy's apply trap called from C++ runs from a stub frame too, but not the microtask queue's.
async function t_pxcb1() {
  await tick().then(function t_pxcb(target, receiver, args) {
    if (args !== undefined) return t_spin();
    JSON.stringify({ toJSON: new Proxy(function () {}, { apply: t_pxcb }) });
  });
}
async function t_px1() {
  await t_px();
}
async function t_px(target, receiver, args) {
  if (args !== undefined) return t_spin();
  await null;
  JSON.stringify({ toJSON: new Proxy(function () {}, { apply: t_px }) });
}

// More .then links than the walk's step bound between t_long_a and t_long_main.
async function t_long_main(links) {
  let promise = t_long_a();
  for (let i = 0; i < links; i++) promise = promise.then((value) => value);
  await promise;
}
async function t_long_a() {
  await t_long_inner();
}
async function t_long_inner() {
  await null;
  t_spin();
}

// A vm context with its own microtask queue drains it synchronously at the end of runInContext,
// so the resumed t_f is also further down the stack as an ordinary call.
const nestedContext = require('vm').createContext({}, { microtaskMode: 'afterEvaluate' });
nestedContext.spin = () => t_spin();
nestedContext.drain = function t_drain() {
  require('vm').runInContext(
    '(async function t_inner_awaiter() { await Promise.resolve("resumed").then(t_f); })()', nestedContext);
};
require('vm').runInContext(`
  function t_f(mode) { return mode === 'outer' ? drain() : spin(); }
  function t_wrap() { t_f('outer'); }
`, nestedContext);
async function t_nested1() {
  await tick();
  nestedContext.t_wrap();
}
// The walk stops at the innermost resumed frame, as it does at a microtask runner, so the frames
// below the nested drain are dropped rather than followed by the inner task's awaiters.
const NESTED_EXPECTED = ['t_spin', 't_f', 't_inner_awaiter'];

async function t_noop() { await null; }

function profileNames(profile) {
  const byId = new Map(profile.nodes.map((node) => [node.id, node]));
  const parent = new Map();
  for (const node of profile.nodes) {
    for (const child of node.children ?? []) parent.set(child, node.id);
  }
  return profile.samples.map((id) => {
    const names = [];
    for (let node = id; node !== undefined; node = parent.get(node)) {
      names.push(byId.get(node).callFrame.functionName);
    }
    return names;
  });
}

function errorStackFrames(stack, { includeAsync }) {
  const frames = [];
  for (const line of stack.split('\n').slice(1)) {
    const match = /^\s*at (async )?([^\s(]+)(?: \[as [^\]]+\])?(?: \(.*:(\d+):\d+\))?/.exec(line);
    if (!match || (match[1] && !includeAsync)) continue;
    // Profiles name functions without the receiver and alias Error.stack adds, as in Object.t_then [as then].
    const name = match[2].replace(/^.*\./, '');
    frames.push({ name, line: match[3] === undefined ? null : Number(match[3]) });
  }
  return frames;
}

function errorStackNames(stack, options) {
  return errorStackFrames(stack, options).map((frame) => frame.name);
}

const isTestFunction = (name) => name.startsWith('t_');

// Repeats the scenario until enough samples land, since a busy build machine can starve the sampler.
async function profileScenario(run, options) {
  let expected = null;
  const stacks = [];
  for (let i = 0; i < MAX_RUNS && stacks.length < MIN_SAMPLES; i++) {
    const once = await profileScenarioOnce(run, options);
    expected ??= once.expected;
    assert.deepStrictEqual(once.expected, expected, 'Error.stack changed between runs');
    stacks.push(...once.stacks);
  }
  return { expected, stacks };
}

async function profileScenarioOnce(run, { asyncFrames, setFlag = true }) {
  if (setFlag) setAsyncFrames(asyncFrames);
  expectedStack = null;
  await tick();
  const handle = v8.startCpuProfile({ sampleInterval: SAMPLE_INTERVAL_MS });
  let profileJson;
  try {
    await run();
  } finally {
    profileJson = handle.stop();
    setAsyncFrames(false);
  }
  const profile = JSON.parse(profileJson);
  assert(expectedStack, 'scenario never captured its expected stack');
  const expected = errorStackNames(expectedStack, { includeAsync: asyncFrames }).filter(isTestFunction);
  const stacks = profileNames(profile).filter((names) => names.includes(expected[0]));
  return { expected, stacks };
}

// Every sampled stack must be a prefix of the expected one (never wrong), and nearly all
// of them must be complete.
function assertStacksMatch({ expected, stacks }, { requireComplete = true } = {}) {
  assert(stacks.length >= MIN_SAMPLES, `only ${stacks.length} samples landed in ${expected[0]} in ${MAX_RUNS} runs`);
  let complete = 0;
  for (const names of stacks) {
    const runner = names.findIndex((name) => MICROTASK_RUNNERS.includes(name));
    assert(runner === -1 || !names.slice(runner + 1).some(isTestFunction),
      `async frames follow the microtask runner: ${names.join(' < ')}`);
    const ours = names.filter(isTestFunction);
    const prefix = expected.slice(0, ours.length);
    assert.deepStrictEqual(ours, prefix,
      `sampled stack isn't a prefix of Error.stack\n  sampled:  ${ours.join(' < ')}\n  expected: ${expected.join(' < ')}`);
    if (ours.length === expected.length) complete++;
  }
  const fraction = complete / stacks.length;
  if (requireComplete) {
    assert(fraction >= MIN_MATCHING_FRACTION,
      `${complete}/${stacks.length} samples had the full stack ${expected.join(' < ')}`);
  }
  return `${complete}/${stacks.length} samples: ${expected.join(' < ')}`;
}

const SCENARIOS = {
  'await chain': t_a1,
  'sync call after await': t_b1,
  'Promise.all': t_c1,
  'Promise.allSettled': t_d1,
  'Promise.any': t_e1,
  '.then callback': t_f1,
  'async generator': t_g1,
  'deferred await': t_h1,
  'recursive await chain': () => t_r(20),
  'resumed function calling itself': t_q1,
  'resumed function burning in its own code': t_k1,
  '.then callback burning in its own code': t_l1,
  'two awaiters on one promise': t_o1,
  'promise resolved with a promise': t_p1,
  'Promise.race': t_race1,
  'resumed after a rejection': t_rj1,
  'thenable': t_th1,
  'async generator resumed by a queued next()': t_ag1,
  'Promise subclass': t_sub1,
  '.then callback calling itself': t_rec1,
  'thenable calling itself': t_threc1,
  'resumed function re-entered from C++': t_nat1,
  '.then callback re-entered from C++': t_natcb1,
  'resumed function re-entered from C++ through a Proxy': t_px1,
  '.then callback re-entered from C++ through a Proxy': t_pxcb1,
};

const results = [];

async function check(name, fn) {
  try {
    results.push({ name, ok: true, detail: await fn() });
  } catch (err) {
    results.push({ name, ok: false, detail: err?.stack ?? String(err) });
  }
}

function patchPresent() {
  const out = require('child_process').spawnSync(process.execPath, ['--v8-options'], { encoding: 'utf8' });
  return out.stdout.includes(`--${FLAG}`);
}

async function correctnessChecks() {
  await check(`V8 has --${FLAG}`, () => {
    assert(patchPresent(), `this node binary lacks --${FLAG}; was the V8 patch dropped?`);
    return 'present';
  });

  // Runs first, before any check sets the flag.
  await check('flag defaults to off', async () =>
    assertStacksMatch(await profileScenario(t_a1, { asyncFrames: false, setFlag: false })));

  for (const [name, run] of Object.entries(SCENARIOS)) {
    await check(`async frames: ${name}`, async () =>
      assertStacksMatch(await profileScenario(run, { asyncFrames: true })));
  }

  await check('async frames past the 255-frame sample limit stay correct', async () => {
    const { expected, stacks } = await profileScenario(() => t_deep(400), { asyncFrames: true });
    assert(expected.length > 300, `Error.stack only had ${expected.length} frames`);
    assertStacksMatch({ expected, stacks }, { requireComplete: false });
    const longest = Math.max(...stacks.map((names) => names.filter(isTestFunction).length));
    assert(longest >= 200 && longest <= 255, `longest sampled stack had ${longest} frames`);
    return `${stacks.length} samples, up to ${longest} of ${expected.length} frames`;
  });

  await check('a resumed function recursing past the 255-frame limit is not truncated', async () => {
    const { expected, stacks } = await profileScenario(t_z1, { asyncFrames: true });
    return assertStacksMatch({ expected, stacks }, { requireComplete: false });
  });

  await check('a promise chain longer than the step bound keeps the frames found before it', async () => {
    const { expected, stacks } = await profileScenario(() => t_long_main(1100), { asyncFrames: true });
    assert.deepStrictEqual(expected, ['t_spin', 't_long_inner', 't_long_a', 't_long_main']);
    const detail = assertStacksMatch({ expected, stacks }, { requireComplete: false });
    const withAwaiter = stacks.filter((names) => names.includes('t_long_a')).length;
    assert(withAwaiter >= stacks.length * MIN_MATCHING_FRACTION,
      `only ${withAwaiter}/${stacks.length} samples kept t_long_a; does reaching kMaxSteps discard appended frames?`);
    return detail;
  });

  await check('a nested microtask checkpoint attaches awaiters to the innermost resumed frame', async () => {
    const { stacks } = await profileScenario(t_nested1, { asyncFrames: true });
    return assertStacksMatch({ expected: NESTED_EXPECTED, stacks });
  });

  // The walk can't see a bound function's target on the stack, so it must leave those samples alone
  // rather than append async frames below the microtask runner.
  await check('bound .then callback: only sync frames', async () =>
    assertStacksMatch(await profileScenario(fromNextTick(t_m1), { asyncFrames: true }), { requireComplete: false }));

  await check('a promise cycle reachable from the running microtask ends the walk', () => {
    const child = require('child_process').spawnSync(process.execPath, [...process.execArgv, __filename, '--promise-cycle'],
      { encoding: 'utf8', timeout: 60_000 });
    assert(child.error?.code !== 'ETIMEDOUT' && child.signal === null && child.status === 0,
      `the profiled promise cycle ${child.signal ? `was killed by ${child.signal}` : `exited with ${child.status}`}; ` +
      `is the async walk still bounded (kMaxSteps, cycle check)?\n${child.stdout}${child.stderr}`);
    return child.stdout.trim();
  });

  for (const [name, run] of [['await chain', t_a1], ['resumed function burning in its own code', t_k1]]) {
    await check(`microtask runner frames are dropped below the resumed function: ${name}`, async () => {
      const withRunner = (stacks) =>
        stacks.filter((names) => names.some((n) => MICROTASK_RUNNERS.includes(n))).length;
      const off = await profileScenario(fromNextTick(run), { asyncFrames: false });
      assert(withRunner(off.stacks) >= off.stacks.length * MIN_MATCHING_FRACTION,
        `only ${withRunner(off.stacks)}/${off.stacks.length} samples ran under a microtask runner with the flag off`);
      const on = await profileScenario(fromNextTick(run), { asyncFrames: true });
      assertStacksMatch(on);
      assert(withRunner(on.stacks) <= on.stacks.length * (1 - MIN_MATCHING_FRACTION),
        `${withRunner(on.stacks)}/${on.stacks.length} samples still contain a microtask runner`);
      return `with the flag off ${withRunner(off.stacks)}/${off.stacks.length} samples contain a microtask runner, ` +
        `with it on ${withRunner(on.stacks)}/${on.stacks.length}`;
    });
  }

  await check('flag off: samples have only sync frames', async () =>
    assertStacksMatch(await profileScenario(t_a1, { asyncFrames: false })));

  await check('flag toggles at runtime', async () => {
    const on = await profileScenario(t_b1, { asyncFrames: true });
    const off = await profileScenario(t_b1, { asyncFrames: false });
    const onAgain = await profileScenario(t_b1, { asyncFrames: true });
    return [on, off, onAgain].map((run) => assertStacksMatch(run)).join('; ');
  });

  await check('toggling the flag keeps code caches valid', () => {
    const before = v8.cachedDataVersionTag();
    setAsyncFrames(true);
    const on = v8.cachedDataVersionTag();
    setAsyncFrames(false);
    assert.strictEqual(on, before,
      `--${FLAG} changes the flag hash, so toggling it invalidates code caches; ` +
      'is it still skipped in ComputeFlagListHash?');
    return `cachedDataVersionTag stays ${before}`;
  });

  await check('Error.stack is unchanged by the flag', async () => {
    setAsyncFrames(true);
    try {
      const stack = await t_stack_outer();
      assert.deepStrictEqual(errorStackNames(stack, { includeAsync: true }).filter(isTestFunction),
        ['t_stack_inner', 't_stack_outer']);
      return 'ok';
    } finally {
      setAsyncFrames(false);
    }
  });

  await check('async frames in a worker thread', () => new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { argv: ['--worker'] });
    worker.on('message', (message) => (message.ok ? resolve(message.detail) : reject(new Error(message.detail))));
    worker.on('error', reject);
    worker.on('exit', (code) => code !== 0 && reject(new Error(`worker exited with ${code}`)));
  }));
}

// Runs in a child process because an unbounded walk hangs the sampled thread. Error.stack hangs
// on this cycle too, so nothing here may capture one.
async function profilePromiseCycle() {
  const results = [
    await profileCycle('a three-promise cycle', 0, () => 0),
    // Brent's check can't confirm this cycle within the walk's step bound.
    await profileCycle('a cycle after 600 .then links', 600, () => 0),
    // The sync frames nearly fill the sample before the cycle is detected; each run leaves a
    // different number of slots.
    await profileCycle('a cycle behind about 250 sync frames', 0, (run) => 244 + run, { needsThreeFreeSlots: true }),
  ];
  console.log(results.map((result) => result.detail).join('\n'));
  process.exitCode = results.every((result) => result.ok) ? 0 : 1;
}

// Two awaiters form part of the cycle: t_cycle_h awaits t_cycle_g, which awaits a promise the
// cycle resolves. Every sampled stack must name each of them at most once.
// With three slots left after t_cycle_head, a walk that stopped at the full sample would store
// t_cycle_g < t_cycle_h < t_cycle_g before detecting the cycle.
async function profileCycle(name, tailLinks, syncDepthOfRun, { needsThreeFreeSlots = false } = {}) {
  let samples = 0;
  let repeated = null;
  const freeSlots = new Set();
  for (let i = 0; i < MAX_RUNS && (samples < MIN_SAMPLES || syncDepthOfRun(i) > 0); i++) {
    const syncDepth = syncDepthOfRun(i);
    let resolveQ;
    const q = new Promise((resolve) => { resolveQ = resolve; });
    async function t_cycle_g() { await q; }
    async function t_cycle_h(promise) { await promise; }
    t_cycle_h(t_cycle_g()).then(resolveQ);
    setAsyncFrames(true);
    const handle = v8.startCpuProfile({ sampleInterval: SAMPLE_INTERVAL_MS });
    const t_cycle_sync = (depth) => (depth > 0 ? t_cycle_sync(depth - 1) : burn(SPIN_MS));
    let tail = Promise.resolve().then(function t_cycle_head() { t_cycle_sync(syncDepth); });
    for (let link = 0; link < tailLinks; link++) tail = tail.then((value) => value);
    tail.then(resolveQ);
    await sleep(0);
    const stacks = profileNames(JSON.parse(handle.stop())).filter((names) => names.includes('t_cycle_head'));
    samples += stacks.length;
    for (const names of stacks) freeSlots.add(MAX_SAMPLE_FRAMES - names.indexOf('t_cycle_head') - 1);
    repeated ??= stacks.find((names) =>
      ['t_cycle_g', 't_cycle_h'].some((fn) => names.filter((n) => n === fn).length > 1));
  }
  const reached = !needsThreeFreeSlots || freeSlots.has(3);
  const ok = samples >= MIN_SAMPLES && !repeated && reached;
  const detail = repeated ? `${name}: awaiters repeat in ${repeated.filter((n) => n.startsWith('t_cycle_')).join(' < ')}`
    : !reached ? `${name}: no sample left 3 free slots (free slots seen: ${[...freeSlots].sort((a, b) => a - b).join(', ')})`
    : `${name}: ${samples} samples, no repeated awaiters`;
  return { ok, detail };
}

async function t_stack_outer() { return await t_stack_inner(); }
async function t_stack_inner() { await null; return new Error().stack; }

async function soak(seconds) {
  await check(`soak for ${seconds}s with concurrent chains, GC churn and runtime toggling`, async () => {
    const end = Date.now() + seconds * 1000;
    let iterations = 0;
    let retained = [];
    const chain = async (depth, id) => {
      if (depth > 0) return await chain(depth - 1, id);
      await (id % 3 === 0 ? sleep(id % 5) : null);
      retained.push(new Array(64).fill(id));
      if (retained.length > 20000) retained = [];
      burn(0.05);
    };
    const handle = v8.startCpuProfile({ sampleInterval: 0.05 });
    try {
      while (Date.now() < end) {
        setAsyncFrames(iterations % 7 !== 0);
        await Promise.all(Array.from({ length: 50 }, (_, id) => chain(id % 40, id)));
        await Promise.all(Object.values(SCENARIOS).map((run) => run().catch(() => {})));
        iterations++;
      }
    } finally {
      handle.stop();
      setAsyncFrames(false);
    }
    return `${iterations} iterations`;
  });
}

async function main() {
  if (process.argv.includes('--promise-cycle')) return await profilePromiseCycle();
  Error.stackTraceLimit = Infinity;
  if (!isMainThread) {
    try {
      const detail = assertStacksMatch(await profileScenario(t_a1, { asyncFrames: true }));
      parentPort.postMessage({ ok: true, detail });
    } catch (err) {
      parentPort.postMessage({ ok: false, detail: err?.stack ?? String(err) });
    }
    return;
  }

  await correctnessChecks();
  const soakIndex = process.argv.indexOf('--soak');
  if (soakIndex !== -1) await soak(Number(process.argv[soakIndex + 1] ?? 30));

  for (const { name, ok, detail } of results) {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${String(detail).split('\n').join('\n      ')}` : ''}`);
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(failed ? `\n${failed} of ${results.length} checks failed` : `\nAll ${results.length} checks passed`);
  process.exitCode = failed ? 1 : 0;
}

if (require.main === module) {
  main();
} else {
  module.exports = {
    SCENARIOS,
    errorStackFrames,
    setAsyncFrames,
    startScenario() { expectedStack = null; },
    expectedStack: () => expectedStack,
  };
}
