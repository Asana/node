'use strict';

// Checks that @datadog/pprof's wall profiler, which LunaServer reports to Datadog through dd-trace,
// gets the async frames from --asana-cpu-profiler-async-frames with the right line for each one:
// the line of the await the async function is suspended at, as in Error.stack. With AsyncLocalStorage
// labels on, the samples must also carry their label.
//
//   node asana-async-cpu-profile-pprof-test.js   (with @datadog/pprof resolvable)

const assert = require('assert');
const { AsyncLocalStorage } = require('async_hooks');
const { time } = require('@datadog/pprof');
const {
  SCENARIOS,
  errorStackFrames,
  setAsyncFrames,
  startScenario,
  expectedStack,
} = require('./asana-async-cpu-profile-test.js');

const MIN_SAMPLES = 20;
const MAX_RUNS = 10;
const isTestFunction = (frame) => frame.name.startsWith('t_');
// The innermost function captures Error.stack on a different line from where it burns CPU.
const describeWithLines = (frames) =>
  frames.map((frame, i) => (i === 0 ? frame.name : `${frame.name}:${frame.line}`)).join(' < ');
const describeNames = (frames) => frames.map((frame) => frame.name).join(' < ');

const LABEL_KEY = 'request';

function sampledStacks(profile) {
  const strings = profile.stringTable.strings;
  const functions = new Map(profile.function.map((fn) => [Number(fn.id), strings[Number(fn.name)]]));
  const locations = new Map(profile.location.map((location) => [Number(location.id), location.line[0]]));
  return profile.sample.flatMap((sample) => {
    const frames = sample.locationId.map((id) => {
      const line = locations.get(Number(id));
      return { name: functions.get(Number(line.functionId)), line: Number(line.line) };
    });
    const labeled = sample.label.some((label) => strings[Number(label.key)] === LABEL_KEY);
    return Array(Number(sample.value[0])).fill({ frames, labeled });
  });
}

// LunaServer's settings: dd-trace turns line numbers off, and LunaServer labels samples through the
// wall profiler's context.
const PRODUCTION_OPTIONS = { lineNumbers: false, withContexts: true };
// With DD_PROFILING_ASYNC_CONTEXT_FRAME_ENABLED, dd-trace enters its own AsyncLocalStorage store and
// sets the context in that async context frame, which the sampler reads while the async frames walk
// runs.
const ASYNC_CONTEXT_OPTIONS = { ...PRODUCTION_OPTIONS, useCPED: true };
const traceStore = new AsyncLocalStorage();

async function runWithLabel(run, options, context) {
  if (!options.withContexts) return await run();
  if (!options.useCPED) {
    time.setContext(context);
    return await run();
  }
  return await traceStore.run(context, async () => {
    time.setContext(context);
    return await run();
  });
}

async function profileOnce(run, options) {
  setAsyncFrames(true);
  startScenario();
  time.start({ intervalMicros: 100, durationMillis: 60_000, lineNumbers: true, ...options });
  let profile;
  try {
    await runWithLabel(run, options, { [LABEL_KEY]: 'asana-async-cpu-profile-pprof-test' });
  } finally {
    profile = time.stop(false, ({ context }) =>
      (context?.context ? { [LABEL_KEY]: context.context[LABEL_KEY] } : {}));
    setAsyncFrames(false);
  }
  assert(expectedStack(), 'scenario never captured its expected stack');
  const expected = errorStackFrames(expectedStack(), { includeAsync: true }).filter(isTestFunction);
  const stacks = sampledStacks(profile)
    .filter(({ frames }) => frames.some((frame) => frame.name === expected[0].name))
    .map(({ frames, labeled }) => ({ frames: frames.filter(isTestFunction), labeled }));
  return { expected, stacks };
}

// Repeats the scenario until enough samples land, since a busy build machine can starve the sampler.
async function profileScenario(run, options = {}) {
  let expected = null;
  const stacks = [];
  for (let i = 0; i < MAX_RUNS && stacks.length < MIN_SAMPLES; i++) {
    const once = await profileOnce(run, options);
    expected ??= once.expected;
    stacks.push(...once.stacks);
  }
  const describe = options.lineNumbers === false ? describeNames : describeWithLines;
  assert(stacks.length >= MIN_SAMPLES, `only ${stacks.length} samples landed in ${describe(expected.slice(0, 1))} in ${MAX_RUNS} runs`);
  const mismatched = stacks.filter(({ frames }) => describe(frames) !== describe(expected));
  const complete = stacks.length - mismatched.length;
  if (complete < stacks.length * 0.9) {
    assert.fail(`${complete}/${stacks.length} samples matched ${describe(expected)}; ` +
      `for example ${describe(mismatched[0].frames)}`);
  }
  let labels = '';
  if (options.useCPED) {
    const labeled = stacks.filter((stack) => stack.labeled).length;
    assert(labeled >= stacks.length * 0.9, `only ${labeled}/${stacks.length} samples carry the AsyncLocalStorage label`);
    labels = `, ${labeled} labeled`;
  }
  return `${complete}/${stacks.length} samples${labels}: ${describe(expected)}`;
}

async function main() {
  Error.stackTraceLimit = Infinity;
  let failed = 0;
  const passes = [
    ['pprof async frames', {}],
    ['pprof async frames with LunaServer settings', PRODUCTION_OPTIONS],
    ['pprof async frames with AsyncLocalStorage labels', ASYNC_CONTEXT_OPTIONS],
  ];
  for (const [label, options] of passes) {
    for (const [name, run] of Object.entries(SCENARIOS)) {
      try {
        console.log(`PASS  ${label}: ${name}\n      ${await profileScenario(run, options)}`);
      } catch (err) {
        failed++;
        console.log(`FAIL  ${label}: ${name}\n      ${String(err?.stack ?? err).split('\n').join('\n      ')}`);
      }
    }
  }
  console.log(failed ? `\n${failed} pprof checks failed` : '\nAll pprof checks passed');
  process.exitCode = failed ? 1 : 0;
}

main();
