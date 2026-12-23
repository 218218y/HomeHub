// Prints one Markdown table from the reports of Measure-Coverage.ps1.
import { execFileSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

/** Where the relative paths of a report start, and which tracked files its suite is responsible for. */
const areas = {
  platform: { base: '.', files: /^platform\/.+\.m[jt]s$/ },
  camera: { base: '.', files: /^apps\/camera\/(?!tests\/|build\/).+\.(?:mjs|mts|js|ts)$/ },
  aircare: { base: 'apps/aircare', files: /^apps\/aircare\/[^/]+\.py$/ },
  climate: { base: 'apps/climate', files: /^apps\/climate\/(?:backend\/.+|run)\.py$/ },
  lighting: { base: 'apps/lighting', files: /^apps\/lighting\/[^/]+\.py$/ },
  switcher: { base: 'apps/switcher', files: /^apps\/switcher\/[^/]+\.py$/ },
  shared: { base: 'shared/python/local_home', files: /^shared\/python\/local_home\/local_home\/.+\.py$/ },
  'dreame-engine': { base: 'apps/dreame', files: /^apps\/dreame\/services\/.+\.rs$/ },
};

/**
 * @param {string} report
 * @param {string} base
 * @returns {Map<string, Map<number, boolean>>} The lines of every file, and whether a test ran them.
 */
export function readReport(report, base) {
  const files = new Map();
  let lines = new Map();
  for (const row of report.split(/\r?\n/)) {
    if (row.startsWith('SF:')) {
      const path = row.slice(3);
      const absolute = isAbsolute(path) ? path : resolve(root, base, path);
      const name = relative(root, absolute).replaceAll('\\', '/');
      lines = files.get(name) ?? new Map();
      files.set(name, lines);
    } else if (row.startsWith('DA:')) {
      const [line, hits] = row.slice(3).split(',').map(Number);
      lines.set(line, Boolean(hits) || lines.get(line) === true);
    }
  }
  return files;
}

/**
 * @param {Map<string, Map<number, boolean>>} report
 * @param {string[]} tracked
 */
export function summarize(report, tracked) {
  let covered = 0;
  let total = 0;
  const unloaded = [];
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

async function main(/** @type {string} */ directory) {
  const tracked = execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 1 << 26 }).split(
    '\0',
  );
  const reports = (await readdir(directory)).filter(name => name.endsWith('.lcov')).sort();
  if (!reports.length) throw new Error('There are no coverage reports in ' + directory);
  const rows = ['| Area | Lines run by tests | Files that no test loads |', '| --- | --- | --- |'];
  const missing = [];
  for (const name of reports) {
    const id = name.slice(0, -'.lcov'.length);
    const area = areas[/** @type {keyof typeof areas} */ (id)];
    if (!area) throw new Error('Unknown coverage area ' + id);
    const report = readReport(await readFile(join(directory, name), 'utf8'), area.base);
    const { covered, total, unloaded } = summarize(
      report,
      tracked.filter(path => area.files.test(path)),
    );
    if (!total) throw new Error('The report of ' + id + ' has no lines of its own sources');
    rows.push(`| ${id} | ${((100 * covered) / total).toFixed(1)}% (${covered} of ${total}) | ${unloaded.length} |`);
    missing.push(...unloaded.map(path => '- `' + path + '`'));
  }
  if (missing.length) rows.push('', 'Not loaded by any test:', '', ...missing);
  console.log(rows.join('\n'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv[2] ?? '.');
