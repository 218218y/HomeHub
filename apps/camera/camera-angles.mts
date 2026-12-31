// The saved angles of a motor camera: a name, where the camera looks, and one small picture of it. Models that keep
// such a list themselves keep it, together with the Xiaomi app. For the others HomeHub keeps it, on all its computers.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { writeAtomicFile } from './atomic-json.mts';
import type { CameraTarget } from './device-inventory.mts';
import { DeviceError } from './device-protocol.mts';
import { runTool as startTool } from './device-tool.mts';
import { dataDirectory } from './runtime-paths.mts';
import { readSettings, serialSettings, writeSettings } from './settings-file.mts';
import { newEdit, readProjection, waiting, type LocalEdit } from './shared-setting.mts';
import { angleLimit, nameLimit, validAngle, type Angle, type SavedAngle } from './angle-rules.mts';

type Stored = Omit<SavedAngle, 'picture'>;
interface Row {
  angles: Stored[];
}
/** One list, and what names it in the camera. */
interface Known {
  angles: Stored[];
  at: number;
  revision?: string;
  index?: Map<string, number>;
}
interface Options {
  /** Holds the pictures. It outlives an update of HomeHub. */
  pictures: string;
  location?: URL;
  runTool?: typeof startTool;
  now?: () => number;
}
export type CameraAngles = ReturnType<typeof cameraAngles>;

// These models have the list. The device tool refuses the others.
const listModels = new Set(['mxiang.camera.c301', 'chuangmi.camera.061a03', 'mxiang.camera.c500os']);
const idPattern = /^[a-f0-9]{24}$/;
const pictureLimit = 96 * 1024;
/** The Xiaomi app may have changed the list of the camera meanwhile. */
const listAge = 5 * 60 * 1000;

const validName = (name: unknown): name is string =>
  typeof name === 'string' &&
  name.length > 0 &&
  name.trim() === name &&
  Buffer.byteLength(name) <= nameLimit &&
  !/[\p{Cc}\p{Cf}]/u.test(name);
const validStored = (value: unknown): value is Stored => {
  const { id, name } = (value ?? {}) as Stored;
  return typeof id === 'string' && idPattern.test(id) && validName(name) && validAngle(value);
};
const validRow = (row: Row | undefined): row is Row =>
  Array.isArray(row?.angles) && row.angles.length <= angleLimit && row.angles.every(validStored);

export function cameraAngles({ pictures, location = dataDirectory, runTool = startTool, now = Date.now }: Options) {
  const known = new Map<string, Known>();
  const inTurn = serialSettings();
  const file = new URL('camera-angles.json', location);

  /** The list that the camera itself keeps. An entry is named by its place in the list and by where it looks. */
  async function cameraList(target: CameraTarget, camera: string, position: object | undefined, signal: AbortSignal) {
    const reply = JSON.parse((await runTool(target, 'cameraPositions', { position }, signal)).toString());
    if (typeof reply?.revision !== 'string' || !Array.isArray(reply.positions))
      throw new DeviceError('cameraSettingsUnverified');
    const index = new Map<string, number>();
    const angles: Stored[] = [];
    for (const item of reply.positions) {
      const { index: place, name, angle, elevation } = item ?? {};
      const id = createHash('sha256')
        .update(JSON.stringify([place, angle, elevation]))
        .digest('hex')
        .slice(0, 24);
      const stored = { id, name: name || 'ללא שם', angle, elevation };
      if (!Number.isInteger(place) || !validAngle(stored)) throw new DeviceError('cameraSettingsUnverified');
      index.set(id, place);
      angles.push(stored);
    }
    const list = { angles, index, revision: reply.revision, at: now() };
    known.set(camera, list);
    await inTurn(() => dropPictures(camera, angles)).catch(() => {});
    return list;
  }

  async function homeRow(camera: string) {
    const cloud = await readProjection<Row>(new URL('camera-angles-cloud.json', location));
    const entries = (await readSettings(file)) as Record<string, Row & LocalEdit>;
    const local = entries[camera];
    const remote = cloud.items?.[camera];
    const row = !waiting(camera, local, cloud) && validRow(remote) ? remote : local;
    if (row && !validRow(row)) throw new DeviceError('anglesUnreadable', 500);
    return { cloud, entries, angles: row?.angles ?? [] };
  }

  async function read(target: CameraTarget, camera: string, signal: AbortSignal): Promise<Known> {
    if (!listModels.has(target.model)) return { angles: (await homeRow(camera)).angles, at: now() };
    const list = known.get(camera);
    if (list && now() - list.at < listAge) return list;
    return cameraList(target, camera, undefined, signal);
  }

  async function writeHome(camera: string, change: (angles: Stored[]) => Stored[]) {
    return inTurn(async () => {
      const { cloud, entries, angles } = await homeRow(camera);
      const next = change(angles);
      entries[camera] = { angles: next, ...newEdit(camera, entries[camera], cloud) };
      await writeSettings(file, entries);
      await dropPictures(camera, next);
      return next;
    });
  }

  /** The edit in the list of the camera. When the list is not the one that was shown, nothing is written. */
  async function writeCamera(target: CameraTarget, camera: string, list: Known, position: object) {
    try {
      // Once the write began it is followed to its end, even if the page closes.
      const edit = { ...position, revision: list.revision };
      return (await cameraList(target, camera, edit, AbortSignal.timeout(20000))).angles;
    } catch (error) {
      known.delete(camera);
      throw error;
    }
  }

  const folder = (camera: string) => join(pictures, camera);
  const picturePath = (camera: string, id: string) => join(folder(camera), id + '.jpg');

  async function dropPictures(camera: string, angles: Stored[]) {
    const kept = new Set(angles.map(({ id }) => id + '.jpg'));
    for (const name of await readdir(folder(camera)).catch(() => []))
      if (name.endsWith('.jpg') && !kept.has(name)) await rm(join(folder(camera), name), { force: true });
  }

  async function savePicture(camera: string, id: string, picture: unknown) {
    const bytes = typeof picture === 'string' ? Buffer.from(picture, 'base64') : undefined;
    if (!bytes || bytes.length > pictureLimit || bytes.readUIntBE(0, 3) !== 0xffd8ff)
      throw new DeviceError('invalidRequest', 400);
    await inTurn(async () => {
      await mkdir(folder(camera), { recursive: true });
      await writeAtomicFile(picturePath(camera, id), bytes);
    });
  }

  async function report(camera: string, angles: Stored[]) {
    return {
      angles: await Promise.all(
        angles.map(async (angle): Promise<SavedAngle> => {
          const saved = await stat(picturePath(camera, angle.id)).catch(() => undefined);
          return { ...angle, ...(saved && { picture: Math.round(saved.mtimeMs) }) };
        }),
      ),
    };
  }

  return {
    list: async (target: CameraTarget, camera: string, signal: AbortSignal) =>
      report(camera, (await read(target, camera, signal)).angles),

    async change(
      target: CameraTarget,
      camera: string,
      request: Record<string, unknown> | undefined,
      signal: AbortSignal,
    ) {
      const { action, id, name, angle, elevation, picture } = request ?? {};
      const list = await read(target, camera, signal);
      const { angles } = list;
      const kept = angles.find(item => item.id === id);
      if (action === 'add' ? !validAngle({ angle, elevation }) : !kept)
        throw action === 'add' ? new DeviceError('invalidRequest', 400) : new DeviceError('cameraAnglesChanged', 409);
      if (action === 'add' || action === 'rename') {
        if (!validName(name)) throw new DeviceError('invalidRequest', 400);
        if (angles.some(item => item.name === name && item !== kept)) throw new DeviceError('angleNameTaken', 409);
      }
      const place = list.index?.get(id as string);
      const own = listModels.has(target.model);
      let next: Stored[];
      switch (action) {
        case 'add': {
          if (angles.length >= angleLimit) throw new DeviceError('anglesFull', 409);
          const where = { angle, elevation } as Angle;
          next = own
            ? await writeCamera(target, camera, list, { action, name, angle: where })
            : await writeHome(camera, now => [
                ...now,
                { id: randomUUID().replaceAll('-', '').slice(0, 24), name: name as string, ...where },
              ]);
          const added = next.find(item => item.name === name);
          // The angle is saved. Its picture can be taken again at any time.
          if (added && picture !== undefined) await savePicture(camera, added.id, picture).catch(() => {});
          break;
        }
        case 'rename':
          next = own
            ? await writeCamera(target, camera, list, { action, index: place, name })
            : await writeHome(camera, now =>
                now.map(item => (item.id === id ? { ...item, name: name as string } : item)),
              );
          break;
        case 'remove':
          next = own
            ? await writeCamera(target, camera, list, { action, index: place })
            : await writeHome(camera, now => now.filter(item => item.id !== id));
          break;
        case 'picture':
          await savePicture(camera, kept!.id, picture);
          next = angles;
          break;
        default:
          throw new DeviceError('invalidRequest', 400);
      }
      return report(camera, next);
    },

    async picture(camera: string, id: string) {
      try {
        return await readFile(picturePath(camera, id));
      } catch {
        throw new DeviceError('angleMissing', 404);
      }
    },
  };
}
