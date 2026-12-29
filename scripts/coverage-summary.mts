// Prints one Markdown table from the reports of Measure-Coverage.ps1.
import { execFileSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

/**
 * Where the relative paths of a report start, which tracked files an area is responsible for, and the least
 * percentage of their lines that tests must run. Raise `least` when the coverage has grown. An area is read
 * from the report of its own name, unless it names the `report` of the suite that runs it.
 */
const areas: Record<string, { report?: string; base: string; files: RegExp; least: number }> = {
  platform: { base: '.', files: /^platform\/.+\.m[jt]s$/, least: 85 },
  // What the pages of all applications share, apart from what only a browser can run.
  'shared-web': {
    report: 'platform',
    base: '.',
    files: /^shared\/(?:node|ui)\/(?!.*\.d\.ts$).+\.(?:mts|js|ts)$/,
    least: 94,
  },
  hub: {
    base: '.',
    files: /^hub\/(?!build).+\.mts$/,
    least: 90,
  },
  camera: { base: '.', files: /^apps\/camera\/(?!tests\/|build\/).+\.(?:mjs|mts|js|ts)$/, least: 86 },
  'camera-tool': { base: '.', files: /^apps\/camera\/device-tool\/(?!.*_test\.go$).+\.go$/, least: 55 },
  aircare: { base: 'apps/aircare', files: /^apps\/aircare\/[^/]+\.py$/, least: 85 },
  climate: { base: 'apps/climate', files: /^apps\/climate\/(?:backend\/.+|run)\.py$/, least: 63 },
  lighting: { base: 'apps/lighting', files: /^apps\/lighting\/[^/]+\.py$/, least: 71 },
  switcher: { base: 'apps/switcher', files: /^apps\/switcher\/[^/]+\.py$/, least: 73 },
  shared: { base: 'shared/python/local_home', files: /^shared\/python\/local_home\/local_home\/.+\.py$/, least: 76 },
  'dreame-engine': { base: 'apps/dreame', files: /^apps\/dreame\/services\/.+\.rs$/, least: 57 },
};

/** The lines of every file, and whether a test ran them. */
type Report = Map<string, Map<number, boolean>>;

export function readReport(report: string, base: string): Report {
  const files: Report = new Map();
  let lines = new Map<number, boolean>();
  for (const row of report.split(/\r?\n/)) {
    if (row.startsWith('SF:')) {
      const path = row.slice(3);
      const absolute = isAbsolute(path) ? path : resolve(root, base, path);
      const name = relative(root, absolute).replaceAll('\\', '/');
      lines = files.get(name) ?? new Map();
      files.set(name, lines);
    } else if (row.startsWith('DA:')) {
      const [line = 0, hits] = row.slice(3).split(',').map(Number);
      lines.set(line, Boolean(hits) || lines.get(line) === true);
    }
  }
  return files;
}

/** Where the build puts the sources of the camera tool among those of its library. */
const goPackages: Record<string, string> = {
  'cmd/camera-hub/': 'apps/camera/device-tool/',
  'internal/stream/': 'apps/camera/device-tool/bridge/',
};

/** The profile of `go test`: one block of lines in every row, and how often tests ran it. */
export function readGoProfile(profile: string): Report {
  const files: Report = new Map();
  for (const row of profile.split(/\r?\n/)) {
    const [, path = '', name = '', first, last, hits] =
      /^\S*?\/((?:cmd\/camera-hub|internal\/stream)\/)([^/:]+):(\d+)\.\d+,(\d+)\.\d+ \d+ (\d+)$/.exec(row) ?? [];
    if (!goPackages[path]) continue;
    const file = goPackages[path] + name;
    const lines = files.get(file) ?? new Map<number, boolean>();
    files.set(file, lines);
    for (let line = Number(first); line <= Number(last); line++)
      lines.set(line, Number(hits) > 0 || lines.get(line) === true);
  }
  return files;
}

export function summarize(report: Report, tracked: string[]) {
  let covered = 0;
  let total = 0;
  const unloaded: string[] = [];
  for (const file of tracked) {
    const lines = report.get(file);
    if (!lines) unloaded.push(file);
    for (const hit of lines?.values() ?? []) {
      total += 1;
      covered += Number(hit);
    }
  }
  return { covered, total, unloaded };
}

/** What to say when the tests of an area run less of it than they did, and nothing while they do not. */
export function shortfall(id: string, share: number, least: number) {
  return share < least ? `${id}: tests run ${share.toFixed(1)}% of the lines, and the least is ${least}%` : null;
}

async function main(directory: string) {
  const tracked = execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 1 << 26 }).split(
    '\0',
  );
  const reports = (await readdir(directory)).filter(name => /\.(?:lcov|cover)$/.test(name)).sort();
  if (!reports.length) throw new Error('There are no coverage reports in ' + directory);
  const rows = ['| Area | Lines run by tests | Files that no test loads |', '| --- | --- | --- |'];
  const missing: string[] = [];
  const short: string[] = [];
  for (const name of reports) {
    const [suite = ''] = name.split('.');
    const read = Object.entries(areas).filter(([id, area]) => (area.report ?? id) === suite);
    if (!read.length) throw new Error('Unknown coverage area ' + suite);
    const text = await readFile(join(directory, name), 'utf8');
    for (const [id, area] of read) {
      const { covered, total, unloaded } = summarize(
        name.endsWith('.cover') ? readGoProfile(text) : readReport(text, area.base),
        tracked.filter(path => area.files.test(path)),
      );
      if (!total) throw new Error('The report of ' + id + ' has no lines of its own sources');
      const share = (100 * covered) / total;
      rows.push(`| ${id} | ${share.toFixed(1)}% (${covered} of ${total}) | ${unloaded.length} |`);
      const problem = shortfall(id, share, area.least);
      if (problem) short.push(problem);
      missing.push(...unloaded.map(path => '- `' + path + '`'));
    }
  }
  if (missing.length) rows.push('', 'Not loaded by any test:', '', ...missing);
  console.log(rows.join('\n'));
  if (!short.length) return;
  console.error(short.join('\n'));
  process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv[2] ?? '.');
