import { createRoot } from 'react-dom/client';
import { App } from './app.tsx';
import { establishPageRole } from '../../../shared/ui/react/device-client.ts';

void establishPageRole().then(() => createRoot(document.getElementById('app')!).render(<App />));
