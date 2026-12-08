import { readFile, readdir, lstat, mkdtemp, copyFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { buildCloudWeb, defaultCloudConfig, publicFiles } from './build-cloud-web.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
export const wranglerVersion = '4.171.1';
export function deploySettings(value) {
  if (!value || Object.keys(value).sort().join(',') !== 'accountId,projectName' ||
      typeof value.accountId !== 'string' || !/^[a-f0-9]{32}$/.test(value.accountId) ||
      typeof value.projectName !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,56}[a-z0-9])?$/.test(value.projectName)) {
    throw new Error('Set accountId and projectName in config/cloud-deploy.local.json');
  }
  return value;
}
export function productionBranch(project, settings, cloudOrigin) {
  if (project?.name !== settings.projectName || project.source ||
      !Array.isArray(project.domains) || !project.domains.includes(new URL(cloudOrigin).hostname) ||
      typeof project.production_branch !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,99}$/.test(project.production_branch)) {
    throw new Error('Expected a Direct Upload Pages project with the configured custom domain and production branch. Check the Cloudflare dashboard.');
  }
  return project.production_branch;
}
export async function getProject(settings, token, request = fetch) {
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${settings.accountId}/pages/projects/${settings.projectName}`;
  const response = await request(endpoint, { headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`Cloudflare project lookup failed (HTTP ${response.status}); verify the account, project and Pages Edit token.`);
  const body = await response.json();
  if (body.success !== true || !body.result) throw new Error('Cloudflare project lookup did not succeed');
  return body.result;
}
export async function snapshotPublicFiles(source, destination) {
  const entries = await readdir(source, { withFileTypes: true });
  if (entries.length !== publicFiles.length || entries.some(entry => !entry.isFile() || !publicFiles.includes(entry.name))) {
    throw new Error('Unexpected content in cloud build; nothing uploaded');
  }
  await mkdir(destination);
  for (const name of publicFiles) {
    if (!(await lstat(join(source, name))).isFile()) throw new Error('Unsafe public file');
    await copyFile(join(source, name), join(destination, name));
  }
}
export function wranglerArgs(project, branch) {
  return ['pages', 'deploy', 'site', `--project-name=${project}`, `--branch=${branch}`];
}
function runProcess(command, args, cwd, env) {
  return new Promise((ok, fail) => {
    const child = spawn(command, args, { cwd, env, stdio: 'inherit', windowsHide: false });
    child.once('error', fail);
    child.once('close', (code, signal) => code === 0 ? ok() : fail(new Error(`Cloud deployment command failed (${signal || code}); upload not confirmed`)));
  });
}
export async function runWrangler(args, cwd, env) {
  // Install the exact CLI version in an isolated directory, without passing the
  // Cloudflare API token to npm or its install scripts. npm's normal cache is reused.
  const windows = process.platform === 'win32';
  const installArgs = ['install', '--no-save', '--no-package-lock', '--no-audit', '--no-fund', `wrangler@${wranglerVersion}`];
  const tools = join(cwd, 'tools');
  await mkdir(tools);
  const npmEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !/^(CLOUDFLARE_|CF_API_|CF_ACCOUNT_)/i.test(key)));
  await runProcess(windows ? (process.env.ComSpec || 'cmd.exe') : 'npm',
    windows ? ['/d', '/c', 'npm.cmd', ...installArgs] : installArgs, tools, npmEnv);
  const pkgDir = join(tools, 'node_modules', 'wrangler');
  const pkg = JSON.parse(await readFile(join(pkgDir, 'package.json'), 'utf8'));
  if (pkg.version !== wranglerVersion || typeof pkg.bin?.wrangler !== 'string' || !/^\.?\/?bin\/[a-zA-Z0-9._-]+$/.test(pkg.bin.wrangler)) {
    throw new Error('Unexpected Wrangler package version or entry point');
  }
  await runProcess(process.execPath, [join(pkgDir, pkg.bin.wrangler), ...args], cwd, env);
}
export async function deployCloudWeb({ configPath, deployConfigPath, workspace = root, token, request = fetch, run = runWrangler }) {
  const settings = deploySettings(JSON.parse((await readFile(deployConfigPath, 'utf8')).replace(/^\uFEFF/, '')));
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{20,200}$/.test(token)) throw new Error('A Cloudflare Pages Edit API token is required');
  const project = await getProject(settings, token, request);
  let deployedOrigin;
  await buildCloudWeb(configPath, workspace, async (output, origins) => {
    const branch = productionBranch(project, settings, origins.cloudOrigin);
    const temp = await mkdtemp(join(tmpdir(), 'homehub-pages-'));
    try {
      await snapshotPublicFiles(output, join(temp, 'site'));
      console.log(`Deploying ${origins.cloudOrigin} to ${settings.projectName}, production branch ${branch}`);
      await run(wranglerArgs(settings.projectName, branch), temp, {
        ...process.env, CLOUDFLARE_ACCOUNT_ID: settings.accountId, CLOUDFLARE_API_TOKEN: token,
        WRANGLER_SEND_METRICS: 'false', CI: 'true',
      });
      deployedOrigin = origins.cloudOrigin;
    } finally { await rm(temp, { recursive: true, force: true }); }
  });
  return deployedOrigin;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const configPath = await defaultCloudConfig();
    const deployConfigPath = join(root, 'config/cloud-deploy.local.json');
    console.log('Cloudflare accepted deployment: ' + await deployCloudWeb({ configPath, deployConfigPath, token: process.env.CLOUDFLARE_API_TOKEN }));
  } catch (error) { console.error('Deployment failed: ' + error.message); process.exitCode = 1; }
}
