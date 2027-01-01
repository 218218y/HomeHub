import { renderToStaticMarkup } from 'react-dom/server';
import { IconAsset } from '../../../shared/ui/react/Icon.tsx';
import { LiveWorkspace } from './cameras.tsx';
import { RecordingWorkspace } from './recordings.tsx';

export function renderPage(page: 'cameras' | 'recordings') {
  const live = page === 'cameras';
  const prefix = live ? '../' : '../../';
  return (
    '<!doctype html>\n' +
    renderToStaticMarkup(
      <html lang="he" dir="rtl" data-presentation="camera">
        <head>
          <meta charSet="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <meta name="theme-color" content="#111417" />
          <link rel="preload" href={prefix + 'assets/heebo-hebrew.woff2'} as="font" type="font/woff2" crossOrigin="" />
          <link rel="preload" href={prefix + 'assets/heebo-latin.woff2'} as="font" type="font/woff2" crossOrigin="" />
          <link rel="stylesheet" href={prefix + 'assets/presentation.css'} />
          <script src={prefix + 'assets/presentation.js'} blocking="render" />
          <title>{live ? 'מצלמות' : 'הקלטות מצלמות'}</title>
          <link rel="icon" href={prefix + 'favicon.svg'} type="image/svg+xml" />
          <link rel="stylesheet" href={prefix + 'assets/base.css'} />
          <link rel="stylesheet" href={prefix + 'assets/camera-archive.css'} />
          <link rel="stylesheet" href={prefix + 'assets/style.css'} />
          {live && <link rel="stylesheet" href={prefix + 'assets/camera-shell.css'} />}
          {live && <link rel="stylesheet" href={prefix + 'assets/floating-notice.css'} />}
          <script type="module" src={prefix + (live ? 'assets/cameras.js' : 'assets/recordings.js')} />
        </head>
        <body className="cameras-page">
          <IconAsset.Provider value={prefix + 'assets/icons.svg'}>
            {live ? <LiveWorkspace /> : <RecordingWorkspace />}
          </IconAsset.Provider>
        </body>
      </html>,
    )
  );
}
