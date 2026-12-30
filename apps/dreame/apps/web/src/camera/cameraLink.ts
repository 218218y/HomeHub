import {
  decodeCameraAccess,
  decodeCameraAlbum,
  decodeCameraPhoto,
  decodeCameraTalk,
  type Decoder,
} from '../../../../packages/api-contracts/decode';
import { ApiError, prefix, read } from '../api';

/** The requests of the robot's camera to the engine. `scoped` names the robot that the page shows. */
export function cameraLink(scoped: (path: string) => string, csrf: string) {
  const post = <T>(decode: Decoder<T>, body: object, signal: AbortSignal) =>
    read(scoped('/camera'), decode, 'POST', body, csrf, signal);
  return {
    open: (code: string | undefined, signal: AbortSignal) => post(decodeCameraAccess, { action: 'open', code }, signal),
    photo: (session: string, signal: AbortSignal) => post(decodeCameraPhoto, { action: 'photo', session }, signal),
    video: (code: string | undefined, signal: AbortSignal) =>
      post(decodeCameraAccess, { action: 'video', code }, signal),
    videoKey: (key: string, signal: AbortSignal) => post(decodeCameraAccess, { action: 'videoKey', key }, signal),
    /** The pictures and the sound of a started video, as they come. */
    pictures: async (session: string, signal: AbortSignal) => {
      const path = prefix + scoped('/camera/video/' + encodeURIComponent(session));
      const { ok, body } = await fetch(path, { cache: 'no-store', signal });
      if (!ok || !body) throw new ApiError(502, 'videoUnavailable');
      return body;
    },
    /** The robot listens to the page that shows this video, once the answer is here. */
    talk: (session: string, signal: AbortSignal) => post(decodeCameraTalk, { action: 'talk', session }, signal),
    talkEnd: (session: string) => post(decodeCameraTalk, { action: 'talkEnd', session }, AbortSignal.timeout(10_000)),
    /** A-law sound of 16 kHz for the robot. */
    speak: async (session: string, sound: Uint8Array<ArrayBuffer>, signal: AbortSignal) => {
      const { ok } = await fetch(prefix + scoped('/camera/talk/' + encodeURIComponent(session)), {
        method: 'POST',
        cache: 'no-store',
        signal: AbortSignal.any([AbortSignal.timeout(5000), signal]),
        headers: { 'Content-Type': 'application/octet-stream', 'X-Dreame-CSRF': csrf },
        body: sound,
      });
      if (!ok) throw new Error('the robot does not listen');
    },
    album: (signal: AbortSignal) =>
      read(scoped('/camera/photos'), decodeCameraAlbum, 'GET', undefined, undefined, signal),
    picture: (id: string) => prefix + scoped('/camera/photos/' + encodeURIComponent(id)),
  };
}
export type CameraLink = ReturnType<typeof cameraLink>;
