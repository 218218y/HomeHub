export function requireDataSchema(spec, ...records) {
  for (const record of records) {
    // Formats produced before the data schema was recorded used schema 1.
    const version = record.dataSchema === undefined ? 1 : record.dataSchema;
    if (version !== spec.dataSchema) throw Object.assign(new Error('This data schema requires an explicit component migration.'), {
      code: 'DATA_SCHEMA_MISMATCH', expose: true,
    });
  }
  return spec;
}
