import { renderToString } from 'react-dom/server';
import { HomeCardGrid } from './home-grid.tsx';
import { Management } from './manage.tsx';

export function renderHubPage(name: 'index' | 'manage', html: string) {
  if (name === 'manage') return html.replace('<!-- management-content -->', () => renderToString(<Management />));
  return html.replace('<!-- home-app-cards -->', () => renderToString(<HomeCardGrid />));
}
