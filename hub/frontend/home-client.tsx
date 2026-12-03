import { createRoot, hydrateRoot } from 'react-dom/client';
import { Home } from './home.tsx';

const mount = document.getElementById('home-apps');
if (mount?.firstElementChild) hydrateRoot(mount, <Home />);
else if (mount) createRoot(mount).render(<Home />);
