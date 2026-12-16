import { createRoot } from 'react-dom/client';
import { App } from './App';
import { establishPageRole } from '../../../shared/ui/react/device-client';

void establishPageRole().then(() => createRoot(document.getElementById('root')!).render(<App />));
