import { createRoot, hydrateRoot } from 'react-dom/client';
import { Management } from './manage.tsx';

const mount = typeof document === 'undefined' ? null : document.getElementById('management');
if (mount?.querySelector('#services')) hydrateRoot(mount, <Management />);
else if (mount) createRoot(mount).render(<Management />);
