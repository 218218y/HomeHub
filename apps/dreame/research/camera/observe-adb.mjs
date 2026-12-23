import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const app = 'com.dreame.smartlife';
const phases = new Set(['baseline', 'open', 'pin', 'viewing', 'closed']);
const linkVisualTags = new Set(['AliFySdk_APITracker', 'AliPlayerEngine', 'AliFySdk', 'LinkVisual', 'LVLivePlayer']);
const connectionField =
  /(?:^|[\s,{])(?:["']?(?:connection[ _-]?type|connect[ _-]?type|play[ _-]?type)["']?)\s*[:=]\s*["']?(LOCAL|SRFLX|RELAY)(?=$|[\s,"'}])/gi;
const rules = [
  ['vendorInit', /\binitCameraSdk\b/i],
  ['vendorStatus', /\bcheckCameraSdkStatus\b/i],
  [
    'vendorAlibaba',
    /\bvendorSuccessCallback[\s,:="'\\]+ali\b|\bcheckCameraSdkStatus\b.*["']vendor["']\s*:\s*["']ali["']/i,
  ],
  [
    'vendorTencent',
    /\bvendorSuccessCallback[\s,:="'\\]+tx\b|\bcheckCameraSdkStatus\b.*["']vendor["']\s*:\s*["']tx["']/i,
  ],
  [
    'vendorAgora',
    /\bvendorSuccessCallback[\s,:="'\\]+agora\b|\bcheckCameraSdkStatus\b.*["']vendor["']\s*:\s*["']agora["']/i,
  ],
  ['alibabaClient', /\b(?:AliPlayerEngine|LinkVisual|Alify)\b/i],
  ['pinCheck', /\b(?:startWithCode|verifyAccessCode)\b|["']piid["']\s*:\s*1102\b/i],
  ['monitorStart', /\bstartMonitor\b|["']operType["']\s*:\s*["']monitor["'].*["']operation["']\s*:\s*["']start["']/i],
  ['keepAlive', /["']operType["']\s*:\s*["']keep_alive["']|\bmonitorKeepAlive\b/i],
  ['videoJoined', /\bonJoinChannelSuccess\b/i],
  ['videoState', /\b(?:onFirstVideoFrame|onRenderingStart)\b/i],
  ['monitorEnd', /\bstopMonitor\b|["']operType["']\s*:\s*["']monitor["'].*["']operation["']\s*:\s*["']end["']/i],
  ['channelError', /\bonChannelError\b/i],
];

function appUid(shell) {
  try {
    const packages = shell('cmd', 'package', 'list', 'packages', '-U', app);
    return /^package:com\.dreame\.smartlife uid:([1-9]\d{0,9})$/m.exec(packages)?.[1];
  } catch {
    return null;
  }
}

export function classify(line, earliest) {
  const match = /^\s*(\d+\.\d+)\s+\d+\s+\d+\s+[VDIWEFAS]\s+([^:]+):\s*(.*)$/.exec(line);
  if (!match || Number(match[1]) < earliest || !/^[\w.<> -]{1,60}$/.test(match[2].trim())) return [];
  const tag = match[2].trim();
  const text = match[3].slice(0, 8192);
  const events = rules.filter(([, pattern]) => pattern.test(text)).map(([event]) => event);
  if (tag === 'AliFySdk_APITracker') events.push('alibabaSdkTracker');
  if (linkVisualTags.has(tag)) {
    const modes = new Set(Array.from(text.matchAll(connectionField), ([, mode]) => mode.toUpperCase()));
    for (const mode of modes) events.push('linkVisual' + mode);
  }
  // In the audited common module 181 this logged callback has a single
  // binding, in AliMainPage. Other modules require their own corroboration.
  if (tag === 'ReactNativeJS' && /\bonRemoteVideoStateChanged\b/.test(text)) events.push('alibabaVideoCallback');
  return events;
}

function sampleAppTraffic(shell, uid) {
  if (!uid) return null;
  try {
    // Sum the UID's kernel accounting rows on Android. No log, payload,
    // interface name, IP address or socket identifier leaves this command.
    const summary = shell(
      `awk '$3=="0x0" && $4==${uid} {rx+=$6; tx+=$8; seen=1} END {if(seen) printf "%.0f %.0f\\n",rx,tx}' /proc/net/xt_qtaguid/stats`,
    );
    if (!/^\d+ \d+$/.test(summary)) return null;
    const [rxBytes, txBytes] = summary.split(' ').map(Number);
    return [rxBytes, txBytes].every(Number.isSafeInteger) ? { rxBytes, txBytes } : null;
  } catch {
    return null;
  }
}

export function trafficDelta(start, end) {
  if (!start || !end || end.rxBytes < start.rxBytes || end.txBytes < start.txBytes) return null;
  return { rxBytes: end.rxBytes - start.rxBytes, txBytes: end.txBytes - start.txBytes };
}

async function observe([adb, serial, duration, output]) {
  const seconds = Number(duration);
  if (
    !adb ||
    !isAbsolute(adb) ||
    !/^[\w.:-]{1,120}$/.test(serial ?? '') ||
    !Number.isInteger(seconds) ||
    seconds < 10 ||
    seconds > 600 ||
    (output && !isAbsolute(output))
  ) {
    throw new Error('Usage: node observe-adb.mjs <absolute adb> <serial> <seconds 10-600> [absolute new report]');
  }
  const shell = (...args) =>
    execFileSync(adb, ['-s', serial, 'shell', ...args], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  const pid = shell('pidof', app);
  if (!/^[1-9]\d{0,9}$/.test(pid)) throw new Error('Open Dreamehome before starting the observation.');
  const earliest = Number(shell('date', '+%s'));
  if (!Number.isInteger(earliest) || earliest <= 0) throw new Error('Android clock unavailable.');
  const version = /\bversionName=(\d[\d.]{1,23})\b/.exec(shell('dumpsys', 'package', app))?.[1] ?? null;
  const uid = appUid(shell);

  const child = spawn(adb, ['-s', serial, 'logcat', '--pid=' + pid, '-b', 'main', '-v', 'epoch', '-T', '1'], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const ended = once(child, 'close');
  const stream = createInterface({ input: child.stdout });
  const operator = createInterface({ input: process.stdin });
  const report = {
    schema: 1,
    appVersion: version,
    startedAt: new Date().toISOString(),
    durationLimitSeconds: seconds,
    phases: [],
  };
  const opened = process.hrtime.bigint();
  let previousSample;
  const sample = () => {
    const next = sampleAppTraffic(shell, uid);
    const current = report.phases.at(-1);
    if (current) current.appTraffic = trafficDelta(previousSample, next);
    previousSample = next;
  };
  const mark = phase => {
    const atSeconds = Math.floor(Number(process.hrtime.bigint() - opened) / 1e9);
    sample();
    report.phases.push({ phase, atSeconds, events: {} });
    console.log('phase ' + phase);
  };
  mark('baseline');
  stream.on('line', line => {
    const current = report.phases.at(-1);
    for (const name of classify(line, earliest)) {
      current.events[name] = (current.events[name] ?? 0) + 1;
      if (current.events[name] === 1) console.log(current.phase + ': ' + name);
    }
  });
  let finished = false;
  operator.on('line', line => {
    const name = line.trim();
    if (phases.has(name) && name !== report.phases.at(-1).phase && report.phases.length < 20) mark(name);
    if (name === 'finish') {
      finished = true;
      child.kill();
    }
  });
  const timer = setTimeout(() => {
    finished = true;
    child.kill();
  }, seconds * 1000);
  let exitCode;
  try {
    [exitCode] = await ended;
  } finally {
    clearTimeout(timer);
    operator.close();
    process.stdin.pause();
    stream.close();
  }
  if (!finished || (exitCode !== 0 && exitCode !== null && process.platform !== 'win32'))
    throw new Error('ADB observation ended unexpectedly.');
  sample();
  report.endedAt = new Date().toISOString();
  const result = JSON.stringify(report, null, 2) + '\n';
  if (output) await writeFile(output, result, { flag: 'wx', mode: 0o600 });
  process.stdout.write(result);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  observe(process.argv.slice(2)).catch(error => {
    // Arguments, Android log lines and child stderr never go to the console.
    console.error(
      error instanceof Error &&
        [
          'Open Dreamehome before starting the observation.',
          'Android clock unavailable.',
          'ADB observation ended unexpectedly.',
        ].includes(error.message)
        ? error.message
        : 'Camera observation could not be completed.',
    );
    process.exitCode = 1;
  });
}
