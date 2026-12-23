export interface SnapshotSpec {
  database?: string;
  persistent?: readonly string[];
  requiredPersistent?: readonly string[];
}

export interface ComponentSchema extends SnapshotSpec {
  dataSchema: number;
  historicalData?: Readonly<Record<string, SnapshotSpec>>;
}

export const versionOk = (version: unknown): version is number =>
  typeof version === 'number' && Number.isSafeInteger(version) && version > 0;

const fileName = /^[\w-][\w.-]*$/;
const validName = (name: unknown): name is string =>
  typeof name === 'string' &&
  fileName.test(name) &&
  !name.endsWith('.') &&
  !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name);

function validSnapshot(value: unknown): value is SnapshotSpec {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const spec = value as Record<string, unknown>;
  if (spec.database !== undefined && !validName(spec.database)) return false;
  const { persistent = [], requiredPersistent = [] } = spec;
  if (
    !Array.isArray(persistent) ||
    !persistent.every(validName) ||
    !Array.isArray(requiredPersistent) ||
    !requiredPersistent.every(name => persistent.includes(name))
  )
    return false;
  const names = spec.database ? [spec.database, ...persistent] : persistent;
  return new Set(names.map(name => name.toLowerCase())).size === names.length;
}

export function validComponentSchema(spec: unknown): spec is ComponentSchema {
  if (
    !spec ||
    typeof spec !== 'object' ||
    !('dataSchema' in spec) ||
    !versionOk(spec.dataSchema) ||
    !validSnapshot(spec)
  )
    return false;
  const current = spec.dataSchema;
  const old = 'historicalData' in spec ? spec.historicalData : undefined;
  if (old === undefined) return true;
  return (
    old !== null &&
    typeof old === 'object' &&
    !Array.isArray(old) &&
    Object.entries(old).every(
      ([key, snapshot]) =>
        versionOk(Number(key)) && String(Number(key)) === key && Number(key) < current && validSnapshot(snapshot),
    )
  );
}

export function snapshotSpec(spec: ComponentSchema, version: number): SnapshotSpec | undefined {
  return version === spec.dataSchema ? spec : spec.historicalData?.[String(version)];
}
