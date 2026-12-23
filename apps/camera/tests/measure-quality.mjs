import { createServer } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { worker, verifyRuntime, archiveIdle } from './camera-lab-runtime.mjs';
import { takeQualityCapture, decodeQualityCapture } from './quality-decode.mjs';

const schema = {
  runtime: { type: 'string' },
  channel: { type: 'string' },
  'decode-ffmpeg': { type: 'string' },
  profiles: { type: 'string', default: 'hd' },
  transports: { type: 'string', default: 'tcp,udp' },
  seconds: { type: 'string', default: '15' },
  rounds: { type: 'string', default: '2' },
  'health-port': { type: 'string', default: '38737' },
  'single-reader': { type: 'boolean' },
};

function choices(value, allowed) {
  const list = value.split(',');
  if (!list.length || new Set(list).size !== list.length || list.some(item => !allowed.includes(item))) {
    throw new Error('Invalid or duplicate profile/transport selection');
  }
  return list;
}

export function qualityPlan(args) {
  const { values } = parseArgs({ args, options: schema });
  if (!values.runtime || !values['single-reader'])
    throw new Error('Provide --runtime and confirm exclusive access with --single-reader');
  const seconds = Number(values.seconds),
    rounds = Number(values.rounds),
    healthPort = Number(values['health-port']);
  if (
    ![seconds, rounds, healthPort].every(Number.isSafeInteger) ||
    seconds < 2 ||
    seconds > 60 ||
    rounds < 1 ||
    rounds > 3 ||
    healthPort < 1024 ||
    healthPort > 65535
  ) {
    throw new Error('Invalid observation limits');
  }
  const profiles = choices(values.profiles, ['0', '1', '2', '3', '4', '5', 'hd']);
  const transports = choices(values.transports, ['auto', 'model', 'tcp', 'udp']);
  const combinations = profiles.flatMap(profile =>
    transports.map(transport => ({
      profile,
      transport,
      windowMs: seconds * 1000,
      ...(values['decode-ffmpeg'] ? { decodeHEVC: true } : {}),
    })),
  );
  if (rounds * combinations.length > 24) throw new Error('Limit a comparison to 24 trials');
  // Reverse the order every other round to reduce warm-up/order bias.
  const trials = Array.from({ length: rounds }, (_, i) =>
    (i % 2 ? [...combinations].reverse() : combinations).map(options => ({ round: i + 1, options })),
  ).flat();
  return {
    runtime: path.resolve(values.runtime),
    channel: values.channel,
    healthPort,
    trials,
    ...(values['decode-ffmpeg'] ? { ffmpeg: path.resolve(values['decode-ffmpeg']) } : {}),
  };
}

export function qualityTarget(inventory, channel) {
  const eligible = camera =>
    camera?.direct && !camera.missing && camera.lens === '0' && camera.model === 'isa.camera.hlc7';
  const candidates =
    channel === undefined
      ? Object.values(inventory).filter(eligible)
      : [Object.hasOwn(inventory, channel) ? inventory[channel] : null].filter(eligible);
  if (candidates.length !== 1) throw new Error('Select exactly one available HLC7 primary channel using --channel');
  const { did, model, host, lens, xiaomiRecord } = candidates[0];
  return { did, model, host, lens, ...(xiaomiRecord ? { managed: true, xiaomiRecord } : {}) };
}

export function observationComplete(report, options) {
  return (
    report?.reportVersion === 2 &&
    report.requestedProfile === options.profile &&
    report.requestedTransport === options.transport &&
    report.requestedWindowMs === options.windowMs &&
    report.result === 'sampled' &&
    report.measuredMs >= options.windowMs &&
    Number.isFinite(report.firstKeyframeMs) &&
    report.videoFrames > 0 &&
    Array.isArray(report.declaredSizes) &&
    report.declaredSizes.length > 0
  );
}

async function main() {
  const plan = qualityPlan(process.argv.slice(2));
  if (!process.env.CAMERA_GO2RTC_CONFIG && !process.env.CAMERA_DATA_DIR)
    throw new Error('Set CAMERA_GO2RTC_CONFIG or CAMERA_DATA_DIR to the local camera profile');
  const runtime = await verifyRuntime(plan.runtime);
  const mutex = createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => {
    mutex.once('error', () => reject(new Error('Another local camera diagnostic may be running')));
    // Same inter-lab mutex as the archive source probe.
    mutex.listen(40942, '127.0.0.1', resolve);
  });
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.on('SIGINT', interrupt);
  process.env.CAMERA_QUALITY_LAB = '1';
  try {
    await archiveIdle(plan.healthPort);
    const inventory = await worker(runtime.binary, { operation: 'inventory' }, 10000, { signal: controller.signal });
    const target = qualityTarget(inventory, plan.channel);
    let complete = 0,
      decodedObservations = 0;
    for (const { round, options } of plan.trials) {
      controller.signal.throwIfAborted();
      await archiveIdle(plan.healthPort);
      const { report, error } = await worker(
        runtime.binary,
        { ...target, operation: 'qualityLab', qualityLab: options },
        options.windowMs + 45000,
        { failureReport: true, signal: controller.signal },
      );
      const capture = takeQualityCapture(report);
      if (plan.ffmpeg && report && !error && !capture)
        throw new Error('Rebuild the diagnostic worker with HEVC capture support');
      let idle = false;
      try {
        await archiveIdle(plan.healthPort);
        idle = true;
      } catch {
        /* Record the failure and stop. */
      }
      if (report && report.reportVersion !== 2) throw new Error('Rebuild the diagnostic worker before using this tool');
      const observed = !error && idle && observationComplete(report, options);
      if (observed) complete++;
      const decode =
        plan.ffmpeg && capture && idle
          ? await decodeQualityCapture(plan.ffmpeg, capture, controller.signal)
          : undefined;
      if (observed && decode?.status === 'decoded') decodedObservations++;
      console.log(
        JSON.stringify({
          round,
          options,
          report,
          error,
          decode,
          observationComplete: observed,
          managedIdleAfter: idle,
          workerSha256: runtime.sha256,
        }),
      );
      if (!idle || (error && !['transport', 'cameraUnavailable', 'timedOut'].includes(error))) break;
      await delay(1500, undefined, { signal: controller.signal });
    }
    console.log(
      JSON.stringify({
        completedObservations: complete,
        plannedObservations: plan.trials.length,
        ...(plan.ffmpeg ? { decodedObservations } : {}),
        qualification: 'observation-only',
      }),
    );
    if (complete !== plan.trials.length || (plan.ffmpeg && decodedObservations !== plan.trials.length))
      process.exitCode = 2;
  } finally {
    process.removeListener('SIGINT', interrupt);
    mutex.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(
      error instanceof SyntaxError
        ? 'Invalid diagnostic arguments or worker response'
        : error.name === 'AbortError'
          ? 'Camera diagnostic cancelled'
          : error.message,
    );
    process.exitCode = 1;
  });
}
