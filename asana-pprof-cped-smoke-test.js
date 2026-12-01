// Checks @datadog/pprof's AsyncContextFrame (CPED) sample labels on this Node build. Stock pprof
// segfaults here on pointer-compressed V8, and a wrong layout in the patch would segfault or
// mislabel, so this fails the image build instead of LunaServer.
// Usage: node [--stress-compaction] asana-pprof-cped-smoke-test.js [soak seconds]
const assert = require('assert');
const { AsyncLocalStorage } = require('async_hooks');
const pprof = require('@datadog/pprof');

const soakSeconds = Number(process.argv[2] ?? 5);

function burn(ms) {
  const end = performance.now() + ms;
  let junk = [];
  while (performance.now() < end) {
    junk.push({ a: Math.random(), b: new Map([[junk.length, 'x'.repeat(16)]]) });
    if (junk.length > 2000) {
      junk = [];
    }
  }
}

async function interleavedLabels() {
  pprof.time.start({ intervalMicros: 500, withContexts: true, useCPED: true, lineNumbers: false });
  const worker = async (steps, msPerStep) => {
    for (let i = 0; i < steps; i++) {
      await new Promise(resolve => setImmediate(resolve));
      burn(msPerStep);
    }
  };
  await Promise.all([
    pprof.time.runWithContext({ label: 'A' }, async () => await worker(60, 3)),
    pprof.time.runWithContext({ label: 'B' }, async () => await worker(60, 1)),
  ]);
  const counts = { A: 0, B: 0 };
  pprof.time.stop(false, ({ context }) => {
    const label = context?.context?.label;
    if (label in counts) {
      counts[label]++;
    }
    return {};
  });
  console.log('labeled samples', JSON.stringify(counts));
  assert(counts.B > 20, `Too few samples labeled B: ${JSON.stringify(counts)}`);
  const ratio = counts.A / counts.B;
  assert(ratio > 1.5 && ratio < 6, `A should get about 3x B's samples: ${JSON.stringify(counts)}`);
}

// Many concurrent labels, a growing and rehashing AsyncContextFrame map, allocation churn and
// profile restarts. Passing means no crash; run under --stress-compaction to move objects.
async function soak() {
  const stores = Array.from({ length: 40 }, () => new AsyncLocalStorage());
  pprof.time.start({ intervalMicros: 100, withContexts: true, useCPED: true });
  let labeled = 0;
  const collect = () =>
    pprof.time.stop(true, ({ context }) => {
      if (context?.context?.id !== undefined) {
        labeled++;
      }
      return {};
    });
  const restarter = setInterval(collect, 1000);
  const deadline = performance.now() + soakSeconds * 1000;
  const task = async id => {
    for (let depth = 0; performance.now() < deadline; depth++) {
      await stores[depth % stores.length].run({ depth }, async () => {
        await new Promise(resolve => setImmediate(resolve));
        burn(0.5);
      });
    }
  };
  await Promise.all(
    Array.from({ length: 30 }, (_, id) => pprof.time.runWithContext({ id }, async () => await task(id)))
  );
  clearInterval(restarter);
  collect();
  pprof.time.stop(false);
  console.log('soak labeled samples', labeled);
  assert(labeled > 0, 'The soak recorded no labeled samples');
}

(async () => {
  console.log(`node ${process.version} pointer compression ${process.config.variables.v8_enable_pointer_compression}`);
  await interleavedLabels();
  await soak();
  console.log('pprof CPED labels work');
})().catch(error => {
  console.error(error);
  process.exit(1);
});
