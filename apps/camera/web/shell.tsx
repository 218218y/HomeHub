import { renderToStaticMarkup } from 'react-dom/server';
import { LiveWorkspace } from './cameras.tsx';
import { RecordingWorkspace } from './recordings.tsx';

export function renderPage(page: 'cameras' | 'recordings') {
  const live = page === 'cameras';
  return '<!doctype html>\n' + renderToStaticMarkup(
    <html lang="he" dir="rtl" data-presentation="camera">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="theme-color" content="#111417" />
        <link rel="stylesheet" href="/assets/presentation.css" />
        <script src="/assets/presentation.js" blocking="render" />
        <title>{live ? 'מצלמות' : 'הקלטות מצלמות'}</title>
        <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
        <link rel="stylesheet" href="/assets/base.css" />
        <link rel="stylesheet" href="/assets/style.css" />
        {live && <link rel="stylesheet" href="/assets/floating-notice.css" />}
        <script type="module" src={live ? '/assets/cameras.js' : '/assets/recordings.js'} />
        <script type="module" src="/assets/camera-shell.js" />
      </head>
      <body className="cameras-page">
        {live ? <LiveWorkspace /> : <RecordingWorkspace />}
      </body>
    </html>,
  );
}
