import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/heebo';
import { App } from './App';
import { documentLanguage, preloadTranslations } from './useTranslations';
import { establishPageRole } from '../../../../../shared/ui/react/device-client';
import '../../../../../shared/ui/floating-notice.css';
import './styles.css';

// The shared presentation script has already set the document language. Load its
// table first so another language does not flash Hebrew; Hebrew resolves at once.
const render = () =>
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
void Promise.allSettled([preloadTranslations(documentLanguage()), establishPageRole()]).then(render);
