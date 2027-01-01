// The files of the camera pages. In an installed release they all lie in `public`; a source tree
// keeps the shared ones and the built pages where they are made.
import { readFile } from 'node:fs/promises';
import { cameraPublicAssets } from './camera-public-assets.mts';
import { readerSource } from './public/bounded-json.js';

const sharedAssets: [file: string, type: string][] = [
  ['base.css', 'text/css'],
  ['camera-archive.css', 'text/css'],
  ['floating-notice.css', 'text/css'],
  ['heebo-hebrew.woff2', 'font/woff2'],
  ['heebo-latin.woff2', 'font/woff2'],
  ['home-shortcuts.js', 'text/javascript'],
  ['icons.svg', 'image/svg+xml'],
  ['pointer-reorder.js', 'text/javascript'],
  ['presentation.css', 'text/css'],
  ['presentation.js', 'text/javascript'],
  ['talk-capture.js', 'text/javascript'],
  ['theme.js', 'text/javascript'],
];
const sharedFiles = new Set([...sharedAssets.map(([file]) => file), 'favicon.svg']);
// Files that `public` only passes on. The modules themselves always lie side by side.
const passedOn = new Set(['bounded-json.js', 'talk-microphone.js']);
const builtFiles = new Set(['cameras.html', 'recordings.html', 'camera-shell.js', 'camera-shell.css']);

const pageFiles = new Map<string, [file: string, type: string]>([
  ...cameraPublicAssets.map((file): [string, [string, string]] => [
    '/assets/' + file,
    [file, file.endsWith('.css') ? 'text/css' : 'text/javascript'],
  ]),
  ...sharedAssets.map((asset): [string, [string, string]] => ['/assets/' + asset[0], asset]),
  ['/assets/camera-shell.css', ['camera-shell.css', 'text/css']],
  ['/assets/camera-shell.js', ['camera-shell.js', 'text/javascript']],
  ['/cameras/', ['cameras.html', 'text/html']],
  ['/cameras/recordings/', ['recordings.html', 'text/html']],
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
]);

export async function pageFile(path: string) {
  const known = pageFiles.get(path);
  if (!known) return;
  const [file, type] = known;
  const source = passedOn.has(file) ? new URL(file, readerSource) : new URL('./public/' + file, import.meta.url);
  const content = await readFile(source).catch(error => {
    if (error.code === 'ENOENT' && sharedFiles.has(file))
      return readFile(new URL('../../shared/ui/' + file, import.meta.url));
    if (error.code === 'ENOENT' && builtFiles.has(file)) return readFile(new URL('./.web/' + file, import.meta.url));
    throw error;
  });
  return { file, type, content };
}
