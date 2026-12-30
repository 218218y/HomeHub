import {
  decodeCameraAccess,
  decodeCameraAlbum,
  decodeCameraPhoto,
  type Decoder,
} from '../../../../packages/api-contracts/decode';
import { prefix, read } from '../api';

/** The requests of the robot's camera to the engine. `scoped` names the robot that the page shows. */
export function cameraLink(scoped: (path: string) => string, csrf: string) {
  const post = <T>(decode: Decoder<T>, body: object, signal: AbortSignal) =>
    read(scoped('/camera'), decode, 'POST', body, csrf, signal);
  return {
    open: (code: string | undefined, signal: AbortSignal) => post(decodeCameraAccess, { action: 'open', code }, signal),
    photo: (session: string, signal: AbortSignal) => post(decodeCameraPhoto, { action: 'photo', session }, signal),
    album: (signal: AbortSignal) =>
      read(scoped('/camera/photos'), decodeCameraAlbum, 'GET', undefined, undefined, signal),
    picture: (id: string) => prefix + scoped('/camera/photos/' + encodeURIComponent(id)),
  };
}
export type CameraLink = ReturnType<typeof cameraLink>;
