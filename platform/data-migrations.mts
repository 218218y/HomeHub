import { validateCameraSnapshot } from './camera-persistence.mts';

export type DataTransform = (directory: string) => void | Promise<void>;

// A migration and a validation step operate only on the staged generation.
export const dataMigrations = new Map<string, ReadonlyMap<number, DataTransform>>();
const dataValidators = new Map<string, ReadonlyMap<number, DataTransform>>([
  ['camera', new Map([[1, validateCameraSnapshot]])],
]);

export function validatorFor(id: string, schema: number): DataTransform | undefined {
  return dataValidators.get(id)?.get(schema);
}
