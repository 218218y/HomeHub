import {
  decodeDriveHold,
  decodeDriveLease,
  decodeDriveLeaveDock,
  decodeDriveRecovery,
  decodeDriveStatus,
  decodeDriveStop,
  type Decoder,
} from '../../../../packages/api-contracts/decode';
import { boundedJson } from '../../../../../../shared/ui/react/device-client.ts';
import { prefix, read } from '../api';

export type Direction = 'forward' | 'left' | 'right' | 'reverse';
type Pace = 'gentle' | 'full';
/** One movement. An arrow to the side bends a drive ahead or back, and alone turns on the spot. */
export type DriveStep = { direction: Direction; pace: Pace; steer?: { side: 'left' | 'right'; pace: Pace } };
export type DriveStatus = ReturnType<typeof decodeDriveStatus>;

/** The requests of manual drive to the engine. Each one is sent once; whether to ask again is the caller's decision. */
export function driveLink(device: string, csrf: string, path: string) {
  const post = <T>(decode: Decoder<T>, body: object, signal: AbortSignal) =>
    read(path, decode, 'POST', body, csrf, signal);
  return {
    status: (signal: AbortSignal) => read(path, decodeDriveStatus, 'GET', undefined, undefined, signal),
    arm: () => post(decodeDriveLease, { action: 'arm', device }, AbortSignal.timeout(11_000)),
    hold: (lease: string, step: DriveStep, sequence: number) =>
      post(decodeDriveHold, { action: 'hold', lease, sequence, ...step }, AbortSignal.timeout(500)),
    rest: (lease: string, sequence: number) =>
      post(decodeDriveHold, { action: 'rest', lease, sequence }, AbortSignal.timeout(500)),
    /** Also reaches the engine from a page that is being closed. */
    async stop(lease: string) {
      const response = await fetch(prefix + path, {
        method: 'POST',
        keepalive: true,
        cache: 'no-store',
        signal: AbortSignal.timeout(6500),
        headers: { 'Content-Type': 'application/json', 'X-Dreame-CSRF': csrf },
        body: JSON.stringify({ action: 'stop', lease }),
      });
      if (!response.ok) throw new Error('drive stop unconfirmed');
      return decodeDriveStop(await boundedJson(response, 64 * 1024)).state;
    },
    leaveDock: () => post(decodeDriveLeaveDock, { action: 'leaveDock', device }, AbortSignal.timeout(12_000)),
    recover: () =>
      post(decodeDriveRecovery, { action: 'recover', device, dockedAndStopped: true }, AbortSignal.timeout(6000)),
  };
}
export type DriveLink = ReturnType<typeof driveLink>;
