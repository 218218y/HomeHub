import {
  decodeCameraAccess,
  decodeCameraAlbum,
  decodeCameraPhoto,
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
    /** The pictures of a started video, as they come. */
    pictures: async (session: string, signal: AbortSignal) => {
      const path = prefix + scoped('/camera/video/' + encodeURIComponent(session));
      const { ok, body } = await fetch(path, { cache: 'no-store', signal });
      if (!ok || !body) throw new ApiError(502, 'videoUnavailable');
      return body;
    },
    album: (signal: AbortSignal) =>
      read(scoped('/camera/photos'), decodeCameraAlbum, 'GET', undefined, undefined, signal),
    picture: (id: string) => prefix + scoped('/camera/photos/' + encodeURIComponent(id)),
  };
}
export type CameraLink = ReturnType<typeof cameraLink>;
