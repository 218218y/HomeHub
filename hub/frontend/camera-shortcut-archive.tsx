import { useContext, useEffect, useRef, useState, type FormEvent } from 'react';
import { Icon, IconAsset } from '../../shared/ui/react/Icon.tsx';
import { checked } from '../../apps/camera/public/camera-http.js';
import { decodeArchiveCatalog, readArchiveJson } from '../../apps/camera/public/archive-contracts.js';
import { recordingConnection } from '../../apps/camera/public/archive-media-lifecycle.js';
import { localParts } from '../../apps/camera/public/archive-timeline-model.js';
import { recordingPlayer } from '../../apps/camera/public/recording-player.js';

type Catalog = ReturnType<typeof decodeArchiveCatalog>;
type Clip = Catalog['clips'][number];
type Props = {
  camera: string;
  direct: boolean;
  expanded: boolean;
  local: string;
  mount: string;
  gateway: boolean;
  close: () => void;
};
const clock = new Intl.DateTimeFormat('he-IL', {
  timeZone: 'Asia/Jerusalem',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  timeZoneName: 'short',
});
const pageSize = 50;

function request(path: RequestInfo | URL, init?: RequestInit) {
  const headers = new Headers(init?.headers);
  headers.set('X-HomeHub-Client', 'shortcut');
  return fetch(path, { ...init, headers, cache: 'no-store', redirect: 'error' });
}

export function CameraShortcutArchive({ camera, direct, expanded, local, mount, gateway, close }: Props) {
  const iconAsset = useContext(IconAsset);
  const screen = useRef<HTMLDivElement>(null);
  const controls = useRef<HTMLDivElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const binding = useRef<
    { player: ReturnType<typeof recordingPlayer>; connection: ReturnType<typeof recordingConnection> } | undefined
  >(undefined);
  const pending = useRef<AbortController | undefined>(undefined);
  const selected = useRef<Clip | undefined>(undefined);
  const [date, setDate] = useState(() => localParts(Date.now() / 1000).date);
  const [catalog, setCatalog] = useState<Catalog>();
  const [page, setPage] = useState(0);
  const [playing, setPlaying] = useState<number>();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const path = gateway ? mount + '/api/devices/' + camera + '/archive' : local + '/archive';

  useEffect(() => {
    if (!screen.current || !controls.current || !status.current) return;
    const lifetime = new AbortController();
    const connection = recordingConnection(gateway ? mount : '', {
      fetcher: (address, init) => {
        if (gateway) return request(address, init);
        const upstream = new URL(String(address), location.origin);
        const params = new URLSearchParams({ camera, view: upstream.searchParams.get('view') ?? '' });
        return request(local + '/archive/session?' + params, init);
      },
    });
    const player = recordingPlayer({
      screen: screen.current,
      controls: controls.current,
      status: status.current,
      fetcher: request,
      iconAsset,
      signal: lifetime.signal,
      onSeek: (at: number) => {
        if (selected.current) void play(selected.current, at);
      },
    });
    binding.current = { player, connection };
    return () => {
      pending.current?.abort();
      lifetime.abort();
      connection.close();
      binding.current = undefined;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- The player calls play later, when it is assigned; it reads its state from refs.
  }, [camera, gateway, iconAsset, local, mount]);

  useEffect(() => {
    binding.current?.player.setZoomMode(expanded ? 'fullscreen' : 'page');
  }, [expanded, camera, gateway, iconAsset, local, mount]);

  async function read(event: FormEvent) {
    event.preventDefault();
    const active = binding.current;
    if (!active || !date || pending.current) return;
    const abort = new AbortController();
    pending.current = abort;
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(35000)]);
    setBusy(true);
    setMessage('טוען הקלטות מכרטיס הזיכרון…');
    setCatalog(undefined);
    setPlaying(undefined);
    selected.current = undefined;
    active.player.reset();
    try {
      const params = new URLSearchParams({ date, refresh: '1' });
      if (!gateway) params.set('camera', camera);
      if (direct) params.set('view', await active.connection.open(camera));
      signal.throwIfAborted();
      const response = await checked(request(path + (gateway ? '?' : '/catalog?') + params, { signal }));
      const result = await readArchiveJson(response, signal, value => decodeArchiveCatalog(value, { date }));
      signal.throwIfAborted();
      setPage(0);
      setCatalog(result);
      setMessage(
        result.clips.length
          ? result.catalogStatus === 'complete'
            ? ''
            : 'מוצגות ההקלטות שאומתו עד כה.'
          : result.catalogStatus === 'complete'
            ? 'אין הקלטות בתאריך שנבחר.'
            : 'לא התקבלו הקלטות מאומתות לתאריך הזה.',
      );
      if (!result.clips.length) active.connection.close();
    } catch {
      active.connection.close();
      if (!abort.signal.aborted) setMessage('טעינת ההקלטות נכשלה. אפשר לנסות שוב.');
    } finally {
      if (pending.current === abort) {
        pending.current = undefined;
        if (!abort.signal.aborted) setBusy(false);
      }
    }
  }

  async function play(clip: Clip, at = clip.start) {
    const active = binding.current;
    if (!active || pending.current) return;
    selected.current = clip;
    setPlaying(clip.start);
    try {
      const params = new URLSearchParams();
      if (!gateway) params.set('camera', camera);
      if (direct) params.set('view', await active.connection.open(camera));
      if (binding.current !== active || selected.current !== clip) return;
      const reopen = direct ? () => active.connection.open(camera, true) : undefined;
      await active.player.play(clip, path + '/' + clip.start + '?' + params, at - clip.start, reopen, undefined);
    } catch {
      if (binding.current === active) setMessage('פתיחת ההקלטה נכשלה. נסו שוב.');
    }
  }

  return (
    <section className="camera-shortcut-archive" aria-label="הקלטות מכרטיס זיכרון" data-no-reorder="">
      <div ref={screen} className="camera-shortcut-archive-screen">
        <div className="archive-placeholder">
          <Icon name="play" />
          <p>בחרו הקלטה לצפייה</p>
        </div>
        <video playsInline muted preload="none" hidden />
      </div>
      <div className="camera-shortcut-archive-panel">
        <form className="native-shortcut-actions" onSubmit={read}>
          <label>
            תאריך{' '}
            <input
              type="date"
              required
              value={date}
              disabled={busy}
              onChange={event => setDate(event.currentTarget.value)}
            />
          </label>
          <button type="submit" disabled={busy}>
            טען הקלטות
          </button>
          <button type="button" onClick={close}>
            חזרה לשידור חי
          </button>
        </form>
        <p role="status">{message}</p>
        {catalog && catalog.clips.length > 0 && (
          <div className="native-shortcut-actions">
            <label>
              תחילת הקטע{' '}
              <select
                value={playing ?? ''}
                onChange={event => {
                  const clip = catalog.clips.find(item => item.start === Number(event.currentTarget.value));
                  if (clip) void play(clip);
                }}
              >
                <option value="">בחרו הקלטה</option>
                {catalog.clips.slice(page * pageSize, (page + 1) * pageSize).map(clip => (
                  <option key={clip.start} value={clip.start}>
                    {clock.format(clip.start * 1000)}
                  </option>
                ))}
              </select>
            </label>
            {page > 0 && (
              <button type="button" onClick={() => setPage(page - 1)}>
                קטעים מוקדמים יותר
              </button>
            )}
            {(page + 1) * pageSize < catalog.clips.length && (
              <button type="button" onClick={() => setPage(page + 1)}>
                קטעים מאוחרים יותר
              </button>
            )}
          </div>
        )}
        <div ref={controls} className="recording-controls native-shortcut-actions" hidden>
          <button className="recording-play" type="button" aria-label="נגן">
            <Icon name="play" />
          </button>
          <button className="recording-audio" type="button" aria-label="הפעל שמע">
            <Icon name="mute" />
          </button>
          <input
            type="range"
            className="recording-volume"
            min="0"
            max="100"
            defaultValue="100"
            aria-label="עוצמת שמע בהקלטה"
            hidden
          />
          <button className="recording-speed" type="button">
            1×
          </button>
          <div className="recording-speed-menu" popover="auto" aria-label="מהירות צפייה">
            {[0.5, 1].map(rate => (
              <button key={rate} type="button" value={rate}>
                {rate}×
              </button>
            ))}
          </div>
        </div>
        <p ref={status} role="status" />
      </div>
    </section>
  );
}
