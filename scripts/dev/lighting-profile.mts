import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdtemp, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { sha256, verify } from '../../platform/integrity.mts';
import { isBackupManifest } from '../../platform/backup-contract.mts';
import { stateId } from '../../platform/component-state.mts';
import { hasCode } from '../error-code.mts';
import { root } from './config.mts';
import { sandboxDirectory } from './control.mts';

const exec = promisify(execFile);
const compare = process.platform === 'win32' ? (value: string) => value.toLowerCase() : (value: string) => value;
const databaseName = 'lighting.sqlite3';

function localAppData() {
  if (!process.env.LOCALAPPDATA) throw new Error('LOCALAPPDATA is required for the Lighting profile.');
  return process.env.LOCALAPPDATA;
}

function overlaps(left: string, right: string) {
  const within = (base: string, path: string) => {
    const suffix = relative(compare(base), compare(path));
    return suffix === '' || (!isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep));
  };
  return within(left, right) || within(right, left);
}

async function regularDirectory(path: string) {
  if (!(await lstat(path)).isDirectory() || compare(await realpath(path)) !== compare(path)) {
    throw new Error('Lighting backup and profile directories must be local and canonical.');
  }
  return path;
}

async function regularFile(path: string, maximum: number) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size === 0 || stat.size > maximum) {
    throw new Error('Lighting backup files must be private regular files within the size limit.');
  }
}

type ProfileFolders = { dataRoot?: string; installRoot?: string; profileRoot?: string };
export async function stageLightingProfile(
  id: string | undefined,
  mode: string | undefined,
  python: string | undefined,
  { dataRoot, installRoot, profileRoot }: ProfileFolders = {},
) {
  if (process.platform !== 'win32') throw new Error('Lighting profile preparation requires Windows.');
  if (!stateId(id) || !mode || !['import', 'preview'].includes(mode))
    throw new Error('Use Dev.cmd profile preview|import lighting BACKUP_ID.');
  if (!python) throw new Error('Use Dev.cmd to prepare the Lighting profile tools.');
  const data = await regularDirectory(resolve(dataRoot ?? process.env.HOMEHUB_DATA ?? join(localAppData(), 'HomeHub')));
  const install = resolve(installRoot ?? process.env.HOMEHUB_INSTALL ?? join(localAppData(), 'Programs/HomeHub'));
  const destinationRoot = await regularDirectory(profileRoot ?? (await sandboxDirectory('lighting-prepared-profiles')));
  const canonicalInstall = await realpath(install).catch(error => {
    if (!hasCode(error, 'ENOENT')) throw error;
    return install;
  });
  if (
    overlaps(data, destinationRoot) ||
    overlaps(canonicalInstall, destinationRoot) ||
    (overlaps(root, destinationRoot) && !profileRoot)
  ) {
    throw new Error('DEV profile storage must be separate from the installation and its data.');
  }
  const backup = await regularDirectory(join(data, 'backups', id));
  const lighting = await regularDirectory(join(backup, 'lighting'));
  const source = join(lighting, databaseName);
  const manifestPath = join(backup, 'backup.json');
  await regularFile(manifestPath, 1024 * 1024);
  await regularFile(source, 64 * 1024 * 1024);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const extra = await lstat(source + suffix).catch(error => {
      if (!hasCode(error, 'ENOENT')) throw error;
    });
    if (extra) throw new Error('The backup must contain a standalone Lighting database.');
  }
  const manifest = await verify(backup, 'backup.json', record => isBackupManifest(record, id));
  const component = manifest.apps.find((app: { id: string }) => app.id === 'lighting');
  if (!component || (component.dataSchema ?? 1) !== 1)
    throw new Error('The backup does not contain a supported Lighting data schema.');

  const path = join(destinationRoot, id);
  if (
    mode === 'import' &&
    (await lstat(path).then(
      () => true,
      error => {
        if (!hasCode(error, 'ENOENT')) throw error;
        return false;
      },
    ))
  )
    throw new Error('This Lighting backup already has a prepared DEV profile.');

  const stage = await mkdtemp(join(destinationRoot, '.lighting-'));
  const privateCopy = join(stage, 'source.sqlite3');
  const candidate = join(stage, databaseName);
  const receipt = join(stage, 'profile.json');
  let published = false;
  try {
    await regularDirectory(stage);
    const shell = join(process.env.SystemRoot ?? 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
    await exec(
      shell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'RemoteSigned',
        '-File',
        join(root, 'scripts/dev/Protect-Profile.ps1'),
        stage,
      ],
      { windowsHide: true, timeout: 8000 },
    );
    await copyFile(source, privateCopy, constants.COPYFILE_EXCL);
    const sourceSha256 = await sha256(privateCopy);
    if (sourceSha256 !== manifest.files['lighting/' + databaseName])
      throw new Error('The Lighting backup changed during preparation.');

    const output = await exec(
      python,
      [
        '-I',
        '-B',
        join(root, 'scripts/dev/lighting_profile.py'),
        privateCopy,
        ...(mode === 'import' ? [candidate] : []),
      ],
      { windowsHide: true, timeout: 12000, maxBuffer: 4096 },
    );
    const summary = JSON.parse(output.stdout);
    if (mode === 'preview') return { backup: id, ...summary };
    const record = {
      schema: 1,
      component: 'lighting',
      purpose: 'live-preparation',
      backup: id,
      sourceSha256,
      sha256: await sha256(candidate),
      schedulesEnabled: false,
      ...summary,
    };
    await writeFile(receipt, JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
    await unlink(privateCopy);
    await rename(stage, path);
    published = true;
    return { path, ...record };
  } finally {
    if (!published) {
      for (const file of [
        privateCopy,
        candidate,
        candidate + '-wal',
        candidate + '-shm',
        candidate + '-journal',
        receipt,
      ]) {
        await unlink(file).catch(error => {
          if (!hasCode(error, 'ENOENT')) throw error;
        });
      }
      await rmdir(stage);
    }
  }
}
