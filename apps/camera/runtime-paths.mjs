import { resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const dataDirectory = process.env.CAMERA_DATA_DIR
  ? pathToFileURL(resolve(process.env.CAMERA_DATA_DIR) + sep)
  : new URL('./local/', import.meta.url);
