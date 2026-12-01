'use strict';

const native = require('./build/Release/async_stack_sampler.node');

/**
 * Starts sampling the main thread's stack, await chain included, every `intervalMicros`. Keeps at
 * most `maxSamples` samples of `maxFrames` frames; later samples are counted as dropped.
 */
function start({ intervalMicros = 10000, maxFrames = 80, maxSamples = 2000, lateFactor = 3 } = {}) {
  native.start({ intervalMicros, maxFrames, maxSamples, lateFactor });
}

/**
 * Stops sampling. Each sample's `stack` is V8's formatted stack string, built on first read, and
 * `inContext(fn)` runs `fn` in the async context that was current when the sample was taken.
 */
function stop() {
  const { holders, contexts, times, late, dropped, failed, captureMs } = native.stop();
  const samples = holders.map((holder, i) => ({
    holder,
    get stack() {
      return holder.stack;
    },
    requestedMicros: times[i * 3],
    servedMicros: times[i * 3 + 1],
    captureNanos: times[i * 3 + 2],
    inContext: fn => native.runInFrame(contexts[i], fn),
  }));
  return { samples, late, dropped, failed, captureMs };
}

module.exports = { start, stop };
