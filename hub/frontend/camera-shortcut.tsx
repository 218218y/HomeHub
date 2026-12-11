import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '../../shared/ui/react/Icon.tsx';
import { AppArtwork } from './home-grid.tsx';
import { createMsePlayer } from '../../apps/camera/public/mse-player.js';
import { startLiveSession } from '../../apps/camera/public/live-session.js';
import { attachZoom } from '../../apps/camera/public/video-zoom.js';
import { bindFullscreen } from '../../apps/camera/public/fullscreen.js';
import { createLiveQualityPreference, liveQualityKey } from '../../apps/camera/public/live-quality-preference.js';
import { boundedJson } from '../../shared/ui/react/bounded-json.mts';
import { usePolling } from '../../shared/ui/react/usePolling.ts';
import { cameraInventoryPath, cameraMovePath, cameraQualityPath, cameraStreamAllowed, cameraStreamPath, decodeCameraShortcut, projectCameraShortcut,
  type CameraDirection, type CameraStream } from './camera-shortcut-contract.mts';

export const cameraMediaSource = () => (window as Window & { ManagedMediaSource?: typeof MediaSource }).ManagedMediaSource ?? window.MediaSource;

const moves: readonly [CameraDirection, string, string][] = [
  ['left', '←', 'הזזה שמאלה'], ['up', '↑', 'הזזה למעלה'], ['down', '↓', 'הזזה למטה'], ['right', '→', 'הזזה ימינה'],
];
const arrow: Partial<Record<string, CameraDirection>> = { ArrowLeft: 'left', ArrowUp: 'up', ArrowDown: 'down', ArrowRight: 'right' };
const fault = 'השידור הופסק. אפשר לנסות להתחבר שוב.';
const waiting = 'ממתין לווידאו…';
type Attempt = { id: string; group?: string; url: string; stream: CameraStream };
type Quality = 'auto' | 'low' | 'high';
const asQuality = (value: unknown): Quality => value === 'low' || value === 'high' ? value : 'auto';
type Control = { kind: 'step'; direction: CameraDirection } | { kind: 'quality'; quality: Exclude<Quality, 'auto'> };
type Player = ReturnType<typeof createMsePlayer>;

async function request(path: string, signal: AbortSignal, body?: object, action?: Control['kind']) {
  const response = await fetch(path, {
    signal, cache: 'no-store', redirect: 'error', method: body ? 'POST' : 'GET',
    headers: { 'X-HomeHub-Client': 'shortcut', ...(body && { 'Content-Type': 'application/json' }), ...(action && { 'X-Camera-Action': action }) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Camera shortcut unavailable');
  }
  return boundedJson(response, signal, body ? 4096 : 1024 * 1024);
}

export function CameraShortcutView({ id, gateway, control, fallback }: { id: string; gateway: boolean; control: boolean; fallback: () => void }) {
  const mount = '/apps/camera';
  const local = '/api/v1/shortcuts/camera/' + id;
  const layer = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const fullscreen = useRef<HTMLButtonElement>(null);
  const viewer = useRef<ReturnType<typeof bindFullscreen> | undefined>(undefined);
  const lastRole = useRef(control);
  const [expanded, setExpanded] = useState(false);
  const session = useRef<{ player: Player; signal: AbortSignal; resume: () => void; dispose: () => void } | undefined>(undefined);
  const pending = useRef<{ kind: Control['kind']; abort: AbortController } | undefined>(undefined);
  const [tab] = useState(() => crypto.randomUUID());
  const [visible, setVisible] = useState(false);
  const [attempt, setAttempt] = useState<Attempt>();
  const [mode, setMode] = useState<CameraStream['mode']>();
  const [preference] = useState(() => {
    try { return createLiveQualityPreference(localStorage); }
    catch { return createLiveQualityPreference(undefined); }
  });
  const [quality, setQuality] = useState<Quality>(() => asQuality(preference.valueFor(id)));
  const [actionStatus, setActionStatus] = useState('');
  const [playing, setPlaying] = useState(false);
  const [sound, setSound] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [resolution, setResolution] = useState('');

  useEffect(() => {
    const host = stage.current, button = fullscreen.current;
    if (!host || !button) return;
    const controls = bindFullscreen(host, button, setExpanded);
    viewer.current = controls;
    return () => { viewer.current = undefined; void controls.close(false); };
  }, []);

  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key !== liveQualityKey && event.key !== null) return;
      try {
        if (event.storageArea === localStorage && preference.sync(localStorage.getItem(liveQualityKey))) {
          setQuality(asQuality(preference.valueFor(id)));
          setActionStatus('');
        }
      } catch { /* Browser storage is optional. */ }
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [id, preference]);

  useEffect(() => {
    if (lastRole.current !== control) {
      lastRole.current = control;
      pending.current?.abort.abort();
      setAttempt(undefined);
      setActionStatus('');
    }
  }, [control]);

  useEffect(() => {
    const node = layer.current;
    if (!node) return;
    let inView = false;
    const hide = () => {
      session.current?.dispose();
      void viewer.current?.close(false);
      setActionStatus('');
      setAttempt(undefined);
      setStatus('');
      setVisible(false);
    };
    const update = () => { if (inView && !document.hidden) setVisible(true); else hide(); };
    const observer = new IntersectionObserver(([entry]) => { inView = entry?.isIntersecting === true; update(); }, { threshold: 0.01 });
    observer.observe(node);
    document.addEventListener('visibilitychange', update);
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', update);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', update);
    };
  }, []);

  const read = useCallback(async (signal: AbortSignal) => {
    if (!visible) throw new Error('Camera shortcut hidden');
    const payload = await request(gateway ? mount + cameraInventoryPath(id) : local, signal);
    return gateway ? projectCameraShortcut(id, payload) : decodeCameraShortcut(id, payload);
  }, [id, local, gateway, visible]);
  const observation = usePolling(read, 6000, 9000, id);
  const camera = observation.value;
  const selected = mode ?? (camera?.direct ? 'xiaomi' : 'go2rtc');
  const current = observation.freshness === 'current' && camera?.freshness === 'current';
  const ready = !!camera && camera.freshness === 'current' && camera.power === 'allowed' &&
    (selected === 'xiaomi' ? camera.direct : camera.go2rtc);
  const active = !!attempt && !!camera && camera.id === attempt.id && camera.group === attempt.group &&
    cameraStreamAllowed(camera, attempt.stream) && visible && lastRole.current === control;

  useEffect(() => {
    if (!attempt || active) return;
    setAttempt(undefined);
    setActionStatus('');
    void viewer.current?.close();
  }, [attempt, active]);

  useEffect(() => {
    const operation = pending.current;
    if (operation && (!current || !control || (operation.kind === 'step' ? !camera?.move : !camera?.qualities))) {
      operation.abort.abort();
    }
  }, [current, control, camera?.move, camera?.qualities]);

  useEffect(() => {
    setPlaying(false);
    setBlocked(false);
    setSound(false);
    setBusy(false);
    setResolution('');
    if (!attempt || !active || !layer.current || !stage.current) return;
    const Source = cameraMediaSource();
    if (!Source) return;
    setStatus('מתחבר…');
    setActionStatus('');
    const node = layer.current, surface = stage.current;
    const playback = startLiveSession<Player>({
      open: (visible, fail) => createMsePlayer(Source, node, attempt.url, visible, fail, attempt.stream.mode === 'xiaomi'),
      visible: () => !document.hidden,
      failed() {
        setStatus(fault);
        setAttempt(undefined);
      },
      playing() {
        playback.setDeadline();
        setPlaying(true);
        setBlocked(false);
        setStatus('בשידור חי');
      },
      stalled() {
        setPlaying(false);
        setStatus(waiting);
        playback.setDeadline(8000, 'playbackStalled');
      },
      autoMuted: () => setSound(false),
      resized: video => {
        const { videoWidth, videoHeight } = video;
        setResolution(videoWidth && videoHeight ? `${videoWidth}×${videoHeight}` : '');
      },
      blocked() {
        playback.setDeadline();
        setBlocked(true);
        setStatus('לחצו לנגן כדי להתחיל צפייה');
      },
    });
    attachZoom(surface, node, () => !playback.signal.aborted && !!playback.player.video.videoWidth, playback.signal);
    playback.setDeadline(25_000, 'initialFrameTimeout');
    const activeSession = {
      player: playback.player,
      signal: playback.signal,
      resume() {
        playback.setDeadline(25_000, 'initialFrameTimeout');
        playback.player.resume();
      },
      dispose() {
        if (playback.signal.aborted) return;
        pending.current?.abort.abort();
        pending.current = undefined;
        session.current = undefined;
        playback.dispose();
      },
    };
    session.current = activeSession;
    return activeSession.dispose;
  }, [attempt, active]);

  function preferredProfile(value: Quality) {
    if (value !== 'auto') return value;
    return (layer.current?.clientWidth ?? 0) * Math.min(2, window.devicePixelRatio || 1) <= 520 ? 'low' : 'high';
  }

  function play() {
    if (blocked && active && session.current) {
      setBlocked(false);
      session.current.resume();
      return;
    }
    if (attempt) {
      setStatus('');
      setActionStatus('');
      setAttempt(undefined);
      return;
    }
    if (!visible || !current || !camera || !ready) return;
    const stream: CameraStream = selected === 'xiaomi' ? {
      mode: selected, tab, owner: crypto.randomUUID(), ...(camera.shared && { dual: true }),
      ...(camera.qualities && { quality: preferredProfile(quality) }),
    } : { mode: selected, tab };
    const url = gateway ? mount + cameraStreamPath(camera, stream) : cameraStreamPath(camera, stream, local + '/stream');
    setAttempt({ id: camera.id, group: camera.group, url, stream });
  }

  function toggleSound() {
    const player = session.current?.player;
    if (!player || !active || !playing) return;
    const muted = !player.video.muted;
    player.video.muted = muted;
    setSound(!muted);
    if (!muted) player.resume();
  }

  async function send(action: Control) {
    const activePlayer = session.current;
    if (!current || !control || !camera || !active || !playing || !attempt?.stream.owner || camera.id !== attempt.id || !activePlayer || pending.current ||
        !(action.kind === 'step' ? camera.move : camera.qualities)) return false;
    const owner = attempt.stream.owner;
    const operation = { kind: action.kind, abort: new AbortController() };
    const signal = AbortSignal.any([activePlayer.signal, operation.abort.signal, AbortSignal.timeout(14000)]);
    pending.current = operation;
    setBusy(true);
    setActionStatus('שולח פקודה…');
    try {
      const path = action.kind === 'step' ? cameraMovePath(camera.id, owner) : cameraQualityPath(camera.id);
      const body = action.kind === 'step' ? { direction: action.direction } : { view: owner, tab, quality: action.quality };
      const localBody = { ...action, id: attempt.id, owner, ...(action.kind === 'quality' && { tab }) };
      const result = await request(gateway ? mount + path : local, signal, gateway ? body : localBody, action.kind);
      if (!result || typeof result !== 'object' || !('sent' in result) || result.sent !== true) throw new Error('Unverified Camera command');
      if (session.current === activePlayer) setActionStatus(action.kind === 'step'
        ? 'פקודת התנועה נשלחה. התנועה טרם אומתה.' : 'שינוי האיכות נשלח. הרזולוציה מוצגת לפי הווידאו שהתקבל.');
      return session.current === activePlayer;
    } catch {
      if (session.current === activePlayer) setActionStatus(action.kind === 'step' ? 'תוצאת פקודת התנועה אינה ידועה.' : 'שינוי איכות הווידאו לא אומת.');
      return false;
    } finally {
      if (pending.current === operation) { pending.current = undefined; setBusy(false); }
    }
  }

  function changeQuality(value: Quality) {
    if (!control || !current || !camera?.qualities || pending.current || (attempt && !playing)) return;
    setQuality(value);
    preference.setCamera(id, value);
    if (attempt) void send({ kind: 'quality', quality: preferredProfile(value) });
  }

  const explanation = !camera ? (observation.freshness === 'loading' ? 'בודק את המצלמה…' : 'המצלמה שנבחרה אינה זמינה')
    : !current ? 'ממתין לאימות המצלמה'
    : camera.power === 'pending' ? 'מצב ההפעלה טרם אומת' : camera.power === 'off' ? 'המצלמה כבויה'
    : !ready ? 'השידור אינו זמין כרגע' : playing && status === 'בשידור חי' ? '' : status;
  const pause = !!attempt && !blocked;

  return <section className="native-shortcut camera-shortcut" aria-label={camera?.name ?? 'מצלמה'}>
    {camera && <div className="native-shortcut-heading"><h3 dir="auto">{camera.name}</h3>
      {playing && <span className="shortcut-status" role="status" data-online="true">בשידור חי</span>}</div>}
    <div ref={stage} className="camera-shortcut-stage" data-playing={playing} tabIndex={0} aria-label="תמונת המצלמה"
      onKeyDown={event => {
        if (event.target !== event.currentTarget || event.key !== 'Enter' || event.repeat) return;
        event.preventDefault();
        void viewer.current?.toggle();
      }}
      onDoubleClick={event => {
        if (!(event.target instanceof Element) || event.target.closest('button, input, select, a, summary, [data-no-reorder]')) return;
        void viewer.current?.toggle();
      }}>
      <button ref={fullscreen} className="camera-shortcut-fullscreen" type="button" onClick={event => { if (event.detail <= 1) void viewer.current?.toggle(); }}
        aria-label={expanded ? 'יציאה ממסך מלא' : 'מסך מלא'} aria-pressed={expanded}>
        <Icon name={expanded ? 'focus' : 'fullscreen'} />
      </button>
      {!playing && <AppArtwork art="camera" />}
      <div ref={layer} className="camera-shortcut-video" aria-label={camera?.name ?? 'וידאו מהמצלמה'} />
      {resolution && <output className="camera-shortcut-resolution" aria-label="רזולוציית הווידאו המדווחת" dir="ltr">{resolution}</output>}
      <button className="camera-shortcut-play" type="button"
        disabled={!attempt && (!ready || !current || !visible)} onClick={event => { if (event.detail <= 1) play(); }}><Icon name={pause ? 'pause' : 'play'} />{pause ? 'השהה' : 'נגן'}</button>
    <div className="native-shortcut-actions camera-shortcut-controls" data-no-reorder="">
      <button type="button" disabled={!playing} aria-pressed={sound} onClick={event => { if (event.detail <= 1) toggleSound(); }}><Icon name={sound ? 'volume' : 'mute'} />{sound ? 'השתק' : 'הפעל שמע'}</button>
      {camera?.direct && camera.go2rtc && <select aria-label="מנוע שידור" value={selected} disabled={!!attempt}
        onChange={event => setMode(event.currentTarget.value === 'xiaomi' ? 'xiaomi' : 'go2rtc')}>
        <option value="xiaomi">Xiaomi</option><option value="go2rtc">go2rtc</option>
      </select>}
      {control && camera?.qualities && selected === 'xiaomi' && <select aria-label="איכות וידאו" value={quality}
        disabled={!current || busy || (!!attempt && !playing)} onChange={event => void changeQuality(asQuality(event.currentTarget.value))}>
        <option value="auto">אוטומטית</option><option value="low">חסכונית</option><option value="high">איכות גבוהה</option>
      </select>}
      {status === fault && <button type="button" onClick={fallback}>תצוגת תאימות</button>}
    </div>
    {control && camera?.move && attempt?.stream.mode === 'xiaomi' && <div className="native-shortcut-actions camera-shortcut-ptz" data-no-reorder="" dir="ltr" role="group" aria-label="כיוון המצלמה"
      onKeyDown={event => {
        const direction = arrow[event.key];
        if (!direction) return;
        event.preventDefault();
        if (!event.repeat) void send({ kind: 'step', direction });
      }}>
      {moves.map(([direction, symbol, label]) => <button key={direction} type="button" disabled={!current || !playing || busy}
        aria-label={label} onClick={event => { if (event.detail <= 1) void send({ kind: 'step', direction }); }}>{symbol}</button>)}
    </div>}
    <p className="native-shortcut-notice camera-shortcut-status" role="status">{explanation}</p>
    <p className="native-shortcut-notice camera-shortcut-action" role="status">{actionStatus}</p>
    </div>
  </section>;
}
