import { useContext, useEffect, useId, useRef } from 'react';
import { archiveController } from '../../apps/camera/public/archive-controller.js';
import { localParts } from '../../apps/camera/public/archive-timeline.js';
import { emptyWorkspace } from '../../apps/camera/public/archive-view.js';
import type { DockView } from '../../apps/camera/public/camera-card-review.js';
import { mountCardWorkspace } from '../../apps/camera/web/archive-workspace.tsx';
import { Icon, IconAsset } from '../../shared/ui/react/Icon.tsx';
import { shortcutFetch } from './shortcut-request.mts';

type Props = {
  camera: string;
  direct: boolean;
  expanded: boolean;
  local: string;
  mount: string;
  gateway: boolean;
  close: (resume: boolean) => void;
};

export function CameraShortcutArchive({ camera, direct, expanded, local, mount, gateway, close }: Props) {
  const id = useId();
  const iconAsset = useContext(IconAsset);
  const card = useRef<HTMLElement>(null);
  const screen = useRef<HTMLDivElement>(null);
  const binding = useRef<ReturnType<typeof archiveController> | undefined>(undefined);
  const current = useRef({ close, expanded });
  current.current = { close, expanded };

  useEffect(() => {
    let dispose: (() => void) | undefined;
    let cancelled = false;
    // The workspace creates its own view root. Mount it after the Hub commits the card.
    queueMicrotask(() => {
      if (cancelled || !card.current || !screen.current) return;
      const date = localParts(Date.now() / 1000).date;
      const initial: DockView = {
        shown: true,
        picture: true,
        phase: 'catalog',
        ready: false,
        working: true,
        mode: 'הקלטות',
        catalog: '',
        clock: '',
        day: date,
      };
      const view = mountCardWorkspace(
        { id, card: card.current, screen: screen.current },
        initial,
        {
          load: () => void load(archive.data?.date ?? date, true),
          returnLive: () => {
            archive.stop();
            current.current.close(true);
          },
          browse: () => {
            location.assign((gateway ? mount : '') + '/cameras/recordings/?camera=' + encodeURIComponent(camera));
          },
          day: day => {
            if (day) void load(day);
          },
        },
        emptyWorkspace,
        iconAsset,
      );
      const archive = archiveController(view, {
        active: false,
        externalFullscreen: true,
        mount: gateway ? mount : '',
        fetcher: (address, init) => {
          if (gateway) return shortcutFetch(address, init);
          const url = new URL(String(address), location.origin);
          const endpoint = url.pathname.endsWith('/session')
            ? 'session'
            : url.pathname.endsWith('/archive')
              ? 'catalog'
              : url.pathname.split('/').at(-1);
          url.searchParams.delete('mode');
          url.searchParams.set('camera', camera);
          return shortcutFetch(local + '/archive/' + endpoint + '?' + url.searchParams, init);
        },
        beforeRead(_signal, purpose) {
          if (purpose !== 'catalog') view.showDock({ phase: 'opening', working: false });
        },
        onFrame() {
          view.showDock({ phase: 'archive', mode: 'הקלטות' });
        },
        onCatalog(data) {
          view.showDock({
            day: data.date ?? date,
            ready: data.catalogStatus !== 'miss',
            catalog:
              data.catalogStatus === 'partial' ? 'רשימה חלקית' : data.catalogStatus === 'stale' ? 'רשימה שמורה' : '',
          });
        },
        onTimeline(open) {
          view.trigger.setAttribute('aria-expanded', String(open));
        },
        onReadOutcome(outcome) {
          if (outcome === 'catalog' || outcome === 'catalog-error') archive.release();
          else archive.presentation.revealTimeline();
        },
      });
      binding.current = archive;
      archive.setCamera({ id: camera, features: { direct, recordings: true } });
      archive.presentation.setFullscreen(current.current.expanded);
      archive.presentation.open();
      archive.presentation.revealTimeline();
      void load(date);

      const waiting = () => !cancelled && binding.current === archive && archive.instant === undefined;
      /** Shows the list that the Hub keeps at once, and then reads the card unless it was just read. */
      async function load(day: string, refresh = false) {
        view.showDock({ phase: 'catalog', working: true });
        const saved = refresh ? undefined : await archive.readCached({ date: day, quiet: true });
        if (!waiting()) return;
        const age = Date.now() - Date.parse(saved?.checkedAt ?? '');
        if (!(saved?.catalogStatus === 'complete' && age >= 0 && age < 60_000))
          await archive.load({ date: day, refresh: true });
        if (waiting()) view.showDock({ phase: 'live', working: false });
      }

      dispose = () => {
        archive.destroy();
        view.dispose();
      };
    });
    return () => {
      cancelled = true;
      binding.current = undefined;
      // Remove the nested view after the outer React commit.
      const cleanup = dispose;
      if (cleanup) queueMicrotask(cleanup);
    };
  }, [id, camera, direct, local, mount, gateway, iconAsset]);

  useEffect(() => {
    const presentation = binding.current?.presentation;
    // The nested view draws at once, which React allows only after its own commit.
    queueMicrotask(() => {
      presentation?.setFullscreen(expanded);
      presentation?.revealTimeline();
    });
  }, [expanded]);

  function leave() {
    binding.current?.stop();
    close(true);
  }

  return (
    <section
      ref={card}
      className={`camera-card camera-shortcut-archive archive-handoff${expanded ? ' viewer-fullscreen' : ''}`}
      aria-label="הקלטות מכרטיס זיכרון"
      data-no-reorder=""
    >
      <div ref={screen} className="tile-screen" />
      <button
        type="button"
        className="tile-button camera-shortcut-return"
        aria-label="סגור הקלטות"
        title="חזרה לשידור חי"
        onClick={leave}
      >
        <Icon name="camera" />
      </button>
      <button
        type="button"
        className="archive-timeline-trigger"
        aria-label="ציר הקלטות"
        aria-controls={'camera-timeline-' + id}
        aria-expanded="false"
        onClick={() => binding.current?.presentation.toggleTimeline()}
      />
    </section>
  );
}
