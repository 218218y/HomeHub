import { Component, Suspense, lazy, type ComponentType, type ReactNode } from 'react';
import type { TextKey } from '../../../packages/i18n';

// Screens and editors that the control dashboard does not need are fetched on
// first use. The component is selected by name from its module.
export function lazyComponent<P extends object>(load: () => Promise<ComponentType<P>>) {
  return lazy(async () => ({ default: await load() }));
}

type Props = { children: ReactNode; t: (key: TextKey) => string };

// A missing file (for example after an update replaced the files of an open
// page) or a render error stays inside this section. The dashboard, Stop and the
// live session keep working, and only an explicit tap reloads the page.
export class LazySection extends Component<Props, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    const { children, t } = this.props;
    if (this.state.failed)
      return (
        <section className="panel detail" role="alert">
          <h2>{t('screenFailedTitle')}</h2>
          <p className="info-copy">{t('screenFailedHint')}</p>
          <button type="button" className="secondary-button" onClick={() => window.location.reload()}>
            {t('reloadPage')}
          </button>
        </section>
      );
    return (
      <Suspense
        fallback={
          <p className="info-copy" role="status">
            {t('loading')}
          </p>
        }
      >
        {children}
      </Suspense>
    );
  }
}
