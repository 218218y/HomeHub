// Register one-version steps under their component ID. Each step receives a
// staged generation directory and leaves the original generation untouched.
export const dataMigrations = new Map();

// A schema may register a validator for its JSON or cross-file invariants.
export const dataValidators = new Map();
