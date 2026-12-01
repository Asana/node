// CPU burned under outerA and outerB (weighted 1:3) after several awaits must show both callers in
// the sampled await chain, and each sample's async context must resolve to its caller's store.
// Usage: node [--stress-compaction] smoke-test.js
'use strict';

const assert = require('assert');
const { AsyncLocalStorage } = require('async_hooks');
const sampler = require('./index.js');

const caller = new AsyncLocalStorage();

function burn(ms) {
  const end = performance.now() + ms;
  let junk = [];
  while (performance.now() < end) {
    junk.push({ a: Math.random() });
    if (junk.length > 2000) {
      junk = [];
    }
  }
}

async function leaf(ms) {
  await null;
  burn(ms);
}

async function middle(ms) {
  await new Promise(resolve => setImmediate(resolve));
  await leaf(ms);
}

async function outerA() {
  for (let i = 0; i < 40; i++) await middle(2);
}

async function outerB() {
  for (let i = 0; i < 40; i++) await middle(6);
}

(async () => {
  sampler.start({ intervalMicros: 1000, maxFrames: 80 });
  await Promise.all([
    caller.run('A', async () => await outerA()),
    caller.run('B', async () => await outerB()),
  ]);
  const { samples, late, dropped, failed, captureMs } = sampler.stop();
  const counts = { A: 0, B: 0, mismatched: 0 };
  for (const sample of samples) {
    const stackCaller = /async outerA/.test(sample.stack) ? 'A' : /async outerB/.test(sample.stack) ? 'B' : null;
    if (stackCaller === null) {
      continue;
    }
    counts[stackCaller]++;
    if (sample.inContext(() => caller.getStore()) !== stackCaller) {
      counts.mismatched++;
    }
  }
  console.log(JSON.stringify({ samples: samples.length, ...counts, late, dropped, failed, captureMs }));
  assert(counts.A > 10 && counts.B > 10, 'Both callers should appear in the await chain');
  const ratio = counts.B / counts.A;
  assert(ratio > 1.5 && ratio < 6, `outerB should get about 3x outerA's samples, got ${ratio}`);
  assert.strictEqual(counts.mismatched, 0, 'A sample resolved to the wrong async context');
  assert.strictEqual(failed, 0);
  console.log('async-stack-sampler works');
})().catch(error => {
  console.error(error);
  process.exit(1);
});
