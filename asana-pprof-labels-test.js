'use strict';

// Checks @datadog/pprof's AsyncLocalStorage sample labels (useCPED), which it reads out of V8's
// heap both from its sampling signal handler and from getContext(), on this Node build.
// Concurrent tasks with CPU weights 1, 2 and 4 each run under their own label, set either with
// runWithContext() or, as dd-trace does, with setContext() into a frame that lacks the label.
// Each step nests 1 to 40 other AsyncLocalStorage stores so the async context map grows and
// rehashes, and churns allocations so GCs run while profiles restart every second.
//
//   node asana-pprof-labels-test.js [seconds]
//   node --stress-compaction asana-pprof-labels-test.js [seconds]
//       every task must read back its own label, almost every sample must carry one, and each
//       weight's share of labeled samples must track its CPU weight

const assert = require('assert');
const { AsyncLocalStorage } = require('async_hooks');
const { time } = require('@datadog/pprof');

const stressCompaction = process.execArgv.includes('--stress-compaction');
const seconds = Number(process.argv[2] ?? 10);
const WEIGHTS = { w1: 1, w2: 2, w4: 4 };
const TASKS_PER_WEIGHT = 10;
const MIN_LABELED_SAMPLES = 500;
const MAX_UNLABELED_SHARE = 0.05;
const ALLOCATIONS_PER_UNIT = 10_000;
const extraStores = Array.from({ length: 40 }, () => new AsyncLocalStorage());
// A frame from before time.start() lacks the profiler's key, so setContext() must add it.
const inUnlabeledFrame = extraStores[0].run(0, () => AsyncLocalStorage.snapshot());

// Counted rather than timed, so CPU contention and GC pauses don't flatten the shares.
function burn(units) {
  let junk = [];
  for (let i = 0; i < units * ALLOCATIONS_PER_UNIT; i++) {
    junk.push({ value: Math.random(), map: new Map([[junk.length, 'x'.repeat(16)]]) });
    if (junk.length > 2000) junk = [];
  }
}

function inNestedStores(count, fn) {
  return count === 0 ? fn() : extraStores[count - 1].run(count, () => inNestedStores(count - 1, fn));
}

// setContext() sets the label in the current async context frame in place, so like dd-trace it
// must run inside a store this task entered, never in a frame other tasks share.
async function task({ context, setsContext, index, deadline }) {
  for (let step = 0; performance.now() < deadline; step++) {
    // Staggered by task so a slow run with few steps still nests every depth.
    const nesting = 1 + ((step + 3 * index) % extraStores.length);
    const run = async () => await inNestedStores(nesting, async () => {
      if (setsContext) {
        assert.strictEqual(time.getContext(), undefined, `task ${context.id} started labeled`);
        time.setContext(context);
      }
      await new Promise((resolve) => setImmediate(resolve));
      assert.strictEqual(time.getContext(), context, `task ${context.id} read back another label`);
      burn(WEIGHTS[context.weight]);
    });
    await (setsContext ? inUnlabeledFrame(run) : run());
  }
}

async function main() {
  assert.strictEqual(process.config.variables.v8_enable_pointer_compression, 1,
                     'this test is for pointer-compressed Node');
  const counts = {};
  let profiles = 0;
  const collect = (restart) => {
    time.stop(restart, ({ context }) => {
      if (!context) return {};
      const weight = context.context?.weight ?? '(none)';
      counts[weight] = (counts[weight] ?? 0) + 1;
      return {};
    });
    profiles++;
  };

  time.start({ intervalMicros: 100, withContexts: true, useCPED: true, lineNumbers: false });
  const restarter = setInterval(() => collect(true), 1000);
  const deadline = performance.now() + seconds * 1000;
  const tasks = Object.keys(WEIGHTS).flatMap((weight, w) =>
    Array.from({ length: TASKS_PER_WEIGHT }, (_, i) => {
      const context = { weight, id: `${weight}:${i}` };
      const setsContext = i % 2 === 1;
      const index = w * TASKS_PER_WEIGHT + i;
      const run = async () => await task({ context, setsContext, index, deadline });
      return setsContext ? run() : time.runWithContext(context, run);
    }));
  try {
    await Promise.all(tasks);
  } finally {
    clearInterval(restarter);
    collect(false);
  }

  const labeled = Object.keys(WEIGHTS).reduce((sum, weight) => sum + (counts[weight] ?? 0), 0);
  const unlabeled = counts['(none)'] ?? 0;
  const share = (weight) => (counts[weight] ?? 0) / labeled;
  const shares = Object.keys(WEIGHTS).map((weight) => share(weight).toFixed(3)).join('/');
  console.log(`node ${process.version}, ${profiles} profiles, samples by label ${JSON.stringify(counts)}`);
  console.log(`shares w1/w2/w4 ${shares}, CPU weights 0.143/0.286/0.571`);

  assert(labeled >= MIN_LABELED_SAMPLES, `only ${labeled} labeled samples`);
  assert(unlabeled <= MAX_UNLABELED_SHARE * (labeled + unlabeled),
         `${unlabeled} of ${labeled + unlabeled} samples have no label`);
  assert(Math.abs(share('w4') - 4 / 7) < 0.08 && Math.abs(share('w1') - 1 / 7) < 0.06,
         `label shares ${shares} don't track CPU weights`);
  console.log(`PASS  pprof AsyncLocalStorage labels${stressCompaction ? ' under --stress-compaction' : ''}`);
}

main().catch((err) => {
  console.log(`FAIL  pprof AsyncLocalStorage labels\n      ${String(err?.stack ?? err).split('\n').join('\n      ')}`);
  process.exitCode = 1;
});
