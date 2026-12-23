import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { validateCameraSnapshot } from './camera-persistence.mts';
import { dreameRevocation } from './dreame-data.mts';

export type DataTransform = (directory: string) => void | Promise<void>;

// A migration and a validation step operate only on the staged generation.
export const dataMigrations = new Map<string, ReadonlyMap<number, DataTransform>>([
  // Existing token files remain readable. Schema 2 adds an optional
  // revocation marker that older Dreame versions cannot honor.
  ['dreame', new Map([[1, () => {}]])],
]);
const dataValidators = new Map<string, ReadonlyMap<number, DataTransform>>([
  ['camera', new Map([[1, validateCameraSnapshot]])],
  [
    'dreame',
    new Map([
      [
        2,
        async directory => {
          const marker = await lstat(join(directory, dreameRevocation)).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
          });
          if (marker && (!marker.isFile() || marker.size !== 0)) throw new Error('Invalid Dreame revocation marker');
        },
      ],
    ]),
  ],
]);

export function validatorFor(id: string, schema: number): DataTransform | undefined {
  return dataValidators.get(id)?.get(schema);
}
