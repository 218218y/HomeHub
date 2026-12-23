import { readFile, lstat, mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildCloudWeb, defaultCloudConfig, readCloudConfig } from './build-cloud-web.mts';

import { snapshotPublicFiles } from './cloud-web-artifact.mts';
import { hasCode } from './error-code.mts';
import type { Unchecked } from '../platform/unchecked.mts';
export { snapshotPublicFiles } from './cloud-web-artifact.mts';

const root = fileURLToPath(new URL('../', import.meta.url));
export const wranglerVersion = '4.171.1';
type DeploySettings = { projectName: string; accountId?: string };
/** A Pages project as Cloudflare describes it; every field is checked where it is used. */
type PagesProject = { name?: unknown; source?: unknown; domains?: unknown; production_branch?: unknown };
type Request = (url: string, options: RequestInit) => Promise<Response>;
type Run = (args: string[], cwd: string, env: NodeJS.ProcessEnv) => Promise<void>;
export function deploySettings(value: Unchecked): DeploySettings {
  if (
    !value ||
    Object.keys(value).some(key => !['accountId', 'projectName'].includes(key)) ||
    (value.accountId !== undefined &&
      (typeof value.accountId !== 'string' || !/^[a-f0-9]{32}$/.test(value.accountId))) ||
    typeof value.projectName !== 'string' ||
    !/^[a-z0-9](?:[a-z0-9-]{0,56}[a-z0-9])?$/.test(value.projectName)
  ) {
    throw new Error('Set projectName and optionally accountId in config/cloud-deploy.local.json');
  }
  return value;
}
export function productionBranch(project: PagesProject | null, settings: DeploySettings, cloudOrigin: string) {
  if (
    project?.name !== settings.projectName ||
    project.source ||
    !Array.isArray(project.domains) ||
    !project.domains.includes(new URL(cloudOrigin).hostname) ||
    typeof project.production_branch !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,99}$/.test(project.production_branch)
  ) {
    throw new Error(
      'Expected a Direct Upload Pages project with the configured custom domain and production branch. Check the Cloudflare dashboard.',
    );
  }
  return project.production_branch;
}
export async function getProject(
  settings: DeploySettings,
  token: string,
  request: Request = fetch,
  missingAllowed = false,
): Promise<PagesProject | null> {
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${settings.accountId}/pages/projects/${settings.projectName}`;
  const response = await request(endpoint, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
  });
  if (missingAllowed && response.status === 404) return null;
  if (!response.ok)
    throw new Error(
      `Cloudflare project lookup failed (HTTP ${response.status}); verify account, project and Pages permissions.`,
    );
  const body = await response.json();
  if (body.success !== true || !body.result) throw new Error('Cloudflare project lookup did not succeed');
  return body.result;
}

// Access tokens are opaque to this application. RFC 6750 permits dots,
// plus, slash, tilde and trailing padding, not just URL-safe characters.
// Cloudflare, not a guessed token length or prefix, authenticates the token.
export function isBearerToken(value: unknown): value is string {
  return typeof value === 'string' && !/\s/.test(value) && /^[A-Za-z0-9._~+/-]+=*$/.test(value);
}
export function authToken(output: string): string {
  let credentials: Unchecked;
  try {
    credentials = JSON.parse(output);
  } catch {
    throw new Error(
      'Wrangler returned non-JSON authentication output. Run npx wrangler whoami to check the CLI; do not share auth token output.',
    );
  }
  if (credentials?.type === 'api_key') {
    throw new Error(
      'Wrangler selected a Global API Key, not OAuth. CLOUDFLARE_API_KEY and CLOUDFLARE_EMAIL take precedence over saved login. Clear those variables for this session and retry with the existing OAuth login.',
    );
  }
  if (!['oauth', 'api_token'].includes(credentials?.type)) {
    throw new Error(
      'Wrangler returned an unsupported authentication type (credential output hidden). Check the installed Wrangler version and npx wrangler whoami.',
    );
  }
  if (!isBearerToken(credentials.token)) {
    throw new Error(
      'Wrangler returned a missing or malformed Bearer credential (credential output hidden). Check npx wrangler whoami; logging in again is not required if the existing session works.',
    );
  }
  return credentials.token;
}
type Found = { settings: DeploySettings; project: PagesProject | null };
export async function discoverProject(
  settings: DeploySettings,
  cloudOrigin: string,
  token: string,
  request: Request = fetch,
): Promise<Found> {
  if (settings.accountId) return { settings, project: await getProject(settings, token, request) };
  const matches: Found[] = [];
  for (let page = 1; page <= 100; page++) {
    const response = await request(`https://api.cloudflare.com/client/v4/accounts?page=${page}&per_page=50`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok)
      throw new Error(`Cannot discover Cloudflare accounts (HTTP ${response.status}); set accountId explicitly.`);
    const body = await response.json();
    if (body.success !== true || !Array.isArray(body.result)) throw new Error('Invalid Cloudflare account response');
    for (const account of body.result) {
      const candidate = deploySettings({ ...settings, accountId: account.id });
      if (!candidate.accountId) throw new Error('Cloudflare returned an invalid account');
      const project = await getProject(candidate, token, request, true);
      if (
        project?.name === settings.projectName &&
        Array.isArray(project.domains) &&
        project.domains.includes(new URL(cloudOrigin).hostname)
      ) {
        matches.push({ settings: candidate, project });
      }
    }
    const total = body.result_info?.total_pages;
    if (Number.isInteger(total) ? page >= total : body.result.length < 50) {
      const [match] = matches;
      if (!match || matches.length !== 1)
        throw new Error(
          'Expected exactly one existing Pages project with the configured custom domain. Set accountId/projectName explicitly. Nothing uploaded.',
        );
      return match;
    }
  }
  throw new Error('Too many Cloudflare accounts; specify accountId explicitly.');
}

export function wranglerArgs(project: string, branch: string) {
  return ['pages', 'deploy', 'site', `--project-name=${project}`, `--branch=${branch}`];
}
function runProcess(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  return new Promise<void>((ok, fail) => {
    const child = spawn(command, args, { cwd, env, stdio: 'inherit', windowsHide: false });
    child.once('error', fail);
    child.once('close', (code, signal) =>
      code === 0 ? ok() : fail(new Error(`Cloud deployment command failed (${signal || code}); upload not confirmed`)),
    );
  });
}
async function installWrangler(cwd: string, env: NodeJS.ProcessEnv) {
  // Install the exact CLI version in an isolated directory, without passing the
  // Cloudflare API token to npm or its install scripts. npm's normal cache is reused.
  const windows = process.platform === 'win32';
  const installArgs = [
    'install',
    '--no-save',
    '--no-package-lock',
    '--no-audit',
    '--no-fund',
    `wrangler@${wranglerVersion}`,
  ];
  const tools = join(cwd, 'tools');
  await mkdir(tools);
  const npmEnv = Object.fromEntries(
    Object.entries(env).filter(([key]) => !/^(CLOUDFLARE_|CF_API_|CF_ACCOUNT_)/i.test(key)),
  );
  await runProcess(
    windows ? process.env.ComSpec || 'cmd.exe' : 'npm',
    windows ? ['/d', '/c', 'npm.cmd', ...installArgs] : installArgs,
    tools,
    npmEnv,
  );
  const pkgDir = join(tools, 'node_modules', 'wrangler');
  const pkg = JSON.parse(await readFile(join(pkgDir, 'package.json'), 'utf8'));
  if (
    pkg.version !== wranglerVersion ||
    typeof pkg.bin?.wrangler !== 'string' ||
    !/^\.?\/?bin\/[a-zA-Z0-9._-]+$/.test(pkg.bin.wrangler)
  ) {
    throw new Error('Unexpected Wrangler package version or entry point');
  }
  return join(pkgDir, pkg.bin.wrangler);
}
export async function runWrangler(args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const cli = await installWrangler(cwd, env);
  await runProcess(process.execPath, [cli, ...args], cwd, env);
}
type Deployment = {
  configPath: string;
  deployConfigPath: string;
  workspace?: string;
  token: string;
  request?: Request;
  run?: Run;
};
export async function deployCloudWeb({
  configPath,
  deployConfigPath,
  workspace = root,
  token,
  request = fetch,
  run = runWrangler,
}: Deployment) {
  const requested = deploySettings(JSON.parse((await readFile(deployConfigPath, 'utf8')).replace(/^\uFEFF/, '')));
  if (!isBearerToken(token)) throw new Error('A valid Bearer credential is required');
  const { cloudOrigin } = await readCloudConfig(configPath);
  const { settings, project } = await discoverProject(requested, cloudOrigin, token, request);
  productionBranch(project, settings, cloudOrigin);
  let deployedOrigin: string | undefined;
  await buildCloudWeb(configPath, workspace, async (output, origins, receipt) => {
    const branch = productionBranch(project, settings, origins.cloudOrigin);
    const temp = await mkdtemp(join(tmpdir(), 'homehub-pages-'));
    try {
      await snapshotPublicFiles(output, join(temp, 'site'), receipt);
      console.log(`Deploying ${origins.cloudOrigin} to ${settings.projectName}, production branch ${branch}`);
      await run(wranglerArgs(settings.projectName, branch), temp, {
        ...process.env,
        ...(settings.accountId && { CLOUDFLARE_ACCOUNT_ID: settings.accountId }),
        CLOUDFLARE_API_TOKEN: token,
        WRANGLER_SEND_METRICS: 'false',
        CI: 'true',
      });
      deployedOrigin = origins.cloudOrigin;
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
  return deployedOrigin;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const configPath = await defaultCloudConfig();
    // Fail before installing the CLI or reading credentials if the site config is missing/invalid.
    await readCloudConfig(configPath);
    let deployConfigPath = join(root, 'config/cloud-deploy.local.json');
    try {
      await lstat(deployConfigPath);
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
      deployConfigPath = join(root, 'config/cloud-deploy.example.json');
    }
    const tools = await mkdtemp(join(tmpdir(), 'homehub-wrangler-'));
    try {
      const cli = await installWrangler(tools, process.env);
      // Read auth in the real project directory so Wrangler uses the existing login/profile.
      // Never print stdout/stderr from this credential-producing command.
      let result;
      try {
        result = await promisify(execFile)(process.execPath, [cli, 'auth', 'token', '--json'], {
          cwd: root,
          env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: 'true' },
          timeout: 60000,
          maxBuffer: 128 * 1024,
          windowsHide: true,
        });
      } catch {
        throw new Error(
          'Wrangler authentication unavailable. Run npx wrangler whoami / npx wrangler login in HomeHub, then retry.',
        );
      }
      const token = authToken(result.stdout);
      console.log('Wrangler credential received; verifying the Cloudflare account and project.');
      const run: Run = (args, cwd, env) => runProcess(process.execPath, [cli, ...args], cwd, env);
      console.log(
        'Cloudflare accepted deployment: ' + (await deployCloudWeb({ configPath, deployConfigPath, token, run })),
      );
    } finally {
      await rm(tools, { recursive: true, force: true });
    }
  } catch (error) {
    console.error('Deployment failed: ' + (error instanceof Error ? error.message : error));
    process.exitCode = 1;
  }
}
