import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '../../shared/ui/react/Icon.tsx';
import { AppArtwork } from './home-grid.tsx';
import { createMsePlayer, observeLiveFrames } from '../../apps/camera/public/mse-player.js';
import { usePolling } from '../../shared/ui/react/usePolling.ts';
import { cameraInventoryPath, cameraMovePath, cameraQualityPath, cameraStreamPath, decodeCameraShortcut, projectCameraShortcut,
  type CameraDirection, type CameraStream } from './camera-shortcut-contract.mts';

export const cameraMediaSource = () => (window as Window & { ManagedMediaSource?: typeof MediaSource }).ManagedMediaSource ?? window.MediaSource;

const moves: readonly [CameraDirection, string, string][] = [
  ['left', '←', 'הזזה שמאלה'], ['up', '↑', 'הזזה למעלה'], ['down', '↓', 'הזזה למטה'], ['right', '→', 'הזזה ימינה'],
];
const arrow: Partial<Record<string, CameraDirection>> = { ArrowLeft: 'left', ArrowUp: 'up', ArrowDown: 'down', ArrowRight: 'right' };
const fault = 'השידור הופסק. אפשר לנסות להתחבר שוב.';
const waiting = 'ממתין לווידאו…';
type Attempt = { id: string; url: string; mode: CameraStream['mode']; owner?: string };
type Quality = 'auto' | 'low' | 'high';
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
  const result: unknown = await response.json();
  signal.throwIfAborted();
  return result;
}

export function CameraShortcutView({ id, gateway, control, fallback }: { id: string; gateway: boolean; control: boolean; fallback: () => void }) {
  const mount = '/apps/camera';
  const local = '/api/v1/shortcuts/camera/' + id;
  const layer = useRef<HTMLDivElement>(null);
  const session = useRef<{ player: Player; signal: AbortSignal; dispose: () => void } | undefined>(undefined);
  const pending = useRef<AbortController | undefined>(undefined);
  const [tab] = useState(() => crypto.randomUUID());
  const [visible, setVisible] = useState(false);
  const [attempt, setAttempt] = useState<Attempt>();
  const [mode, setMode] = useState<CameraStream['mode']>();
  const [quality, setQuality] = useState<Quality>('auto');
  const [playing, setPlaying] = useState(false);
  const [sound, setSound] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [resolution, setResolution] = useState('');

  useEffect(() => {
    const node = layer.current;
    if (!node) return;
    let inView = false;
    const hide = () => {
      session.current?.dispose();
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
  const current = observation.freshness === 'current';
  const ready = !!camera && !camera.poweredOff && (selected === 'xiaomi' ? camera.direct : camera.go2rtc);
  const activeId = ready ? camera.id : undefined;
  const active = !!attempt && attempt.id === activeId && visible;

  useEffect(() => {
    setPlaying(false);
    setBlocked(false);
    setSound(false);
    setBusy(false);
    setResolution('');
    if (!attempt || !active || !layer.current) return;
    const Source = cameraMediaSource();
    if (!Source) return;
    setStatus('מתחבר…');
    const lifetime = new AbortController();
    const { signal } = lifetime;
    function fail() {
      if (signal.aborted) return;
      setStatus(fault);
      setAttempt(undefined);
    }
    const player = createMsePlayer(Source, layer.current, attempt.url, () => !document.hidden && !signal.aborted, fail, attempt.mode === 'xiaomi');
    let deadline = window.setTimeout(fail, 25_000);
    const frames = observeLiveFrames(player.video, () => !document.hidden && !signal.aborted, () => {
      clearTimeout(deadline);
      setPlaying(true);
      setBlocked(false);
      setStatus('בשידור חי');
    }, () => {
      setPlaying(false);
      setStatus(waiting);
      clearTimeout(deadline);
      deadline = window.setTimeout(fail, 8000);
    });
    player.video.addEventListener('homehub-auto-muted', () => setSound(false), { signal });
    player.video.addEventListener('resize', () => {
      const { videoWidth, videoHeight } = player.video;
      setResolution(videoWidth && videoHeight ? `${videoWidth}×${videoHeight}` : '');
    }, { signal });
    player.video.addEventListener('homehub-play-blocked', () => {
      clearTimeout(deadline);
      setBlocked(true);
      setStatus('לחצו לנגן כדי להתחיל צפייה');
    }, { signal });
    function dispose() {
      if (signal.aborted) return;
      lifetime.abort();
      pending.current?.abort();
      pending.current = undefined;
      session.current = undefined;
      clearTimeout(deadline);
      frames.stop();
      player.ondisconnect();
    }
    session.current = { player, signal, dispose };
    return dispose;
  }, [attempt, active]);

  function preferredProfile(value: Quality) {
    if (value !== 'auto') return value;
    return (layer.current?.clientWidth ?? 0) * Math.min(2, window.devicePixelRatio || 1) <= 520 ? 'low' : 'high';
  }

  function play() {
    if (blocked && active && session.current) {
      setBlocked(false);
      session.current.player.resume();
      return;
    }
    if (attempt) {
      setStatus('');
      setAttempt(undefined);
      return;
    }
    if (!visible || !current || !camera || !ready) return;
    const stream: CameraStream = selected === 'xiaomi' ? {
      mode: selected, tab, owner: crypto.randomUUID(), ...(camera.shared && { dual: true }),
      ...(camera.qualities && { quality: preferredProfile(quality) }),
    } : { mode: selected, tab };
    const url = gateway ? mount + cameraStreamPath(camera, stream) : cameraStreamPath(camera, stream, local + '/stream');
    setAttempt({ id: camera.id, url, mode: selected, owner: stream.owner });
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
    if (!current || !control || !camera || !active || !playing || !attempt?.owner || camera.id !== attempt.id || !activePlayer || pending.current ||
        !(action.kind === 'step' ? camera.move : camera.qualities)) return false;
    const owner = attempt.owner;
    const operation = new AbortController();
    const signal = AbortSignal.any([activePlayer.signal, operation.signal, AbortSignal.timeout(14000)]);
    pending.current = operation;
    setBusy(true);
    try {
      const path = action.kind === 'step' ? cameraMovePath(camera.id, owner) : cameraQualityPath(camera.id);
      const body = action.kind === 'step' ? { direction: action.direction } : { view: owner, tab, quality: action.quality };
      const localBody = { ...action, id: attempt.id, owner, ...(action.kind === 'quality' && { tab }) };
      const result = await request(gateway ? mount + path : local, signal, gateway ? body : localBody, action.kind);
      if (!result || typeof result !== 'object' || !('sent' in result) || result.sent !== true) throw new Error('Unverified Camera command');
      if (session.current === activePlayer) setStatus('בשידור חי');
      return session.current === activePlayer;
    } catch {
      if (session.current === activePlayer) setStatus(action.kind === 'step' ? 'תוצאת פקודת התנועה אינה ידועה.' : 'שינוי איכות הווידאו לא אומת.');
      return false;
    } finally {
      if (pending.current === operation) { pending.current = undefined; setBusy(false); }
    }
  }

  async function changeQuality(value: Quality) {
    if (!attempt || await send({ kind: 'quality', quality: preferredProfile(value) })) setQuality(value);
  }

  const explanation = camera?.poweredOff ? 'המצלמה כבויה' : !camera ? (current || observation.freshness === 'unavailable' ? 'המצלמה שנבחרה אינה זמינה' : 'בודק את המצלמה…')
    : !ready ? 'השידור אינו זמין כרגע' : !current ? 'ממתין לאימות המצלמה' : playing && status === 'בשידור חי' ? '' : status;
  const pause = !!attempt && !blocked;

  return <section className="native-shortcut camera-shortcut" aria-label={camera?.name ?? 'מצלמה'}>
    {camera && <div className="native-shortcut-heading"><h3 dir="auto">{camera.name}</h3>
      {playing && <span className="shortcut-status" role="status" data-online="true">בשידור חי</span>}</div>}
    <div className="camera-shortcut-stage" data-playing={playing}>
      {!playing && <AppArtwork art="camera" />}
      <div ref={layer} className="camera-shortcut-video" aria-label={camera?.name ?? 'וידאו מהמצלמה'} />
      {resolution && <output className="camera-shortcut-resolution" aria-label="רזולוציית הווידאו המדווחת" dir="ltr">{resolution}</output>}
      <button className="camera-shortcut-play" type="button"
        disabled={!attempt && (!ready || !current || !visible)} onClick={play}><Icon name={pause ? 'pause' : 'play'} />{pause ? 'השהה' : 'נגן'}</button>
    </div>
    <p className="native-shortcut-notice camera-shortcut-status" role="status">{explanation}</p>
    <div className="native-shortcut-actions">
      <button type="button" disabled={!playing} aria-pressed={sound} onClick={toggleSound}><Icon name={sound ? 'volume' : 'mute'} />{sound ? 'השתק' : 'הפעל שמע'}</button>
      {camera?.direct && camera.go2rtc && <select aria-label="מנוע שידור" value={selected} disabled={!!attempt}
        onChange={event => setMode(event.currentTarget.value === 'xiaomi' ? 'xiaomi' : 'go2rtc')}>
        <option value="xiaomi">Xiaomi</option><option value="go2rtc">go2rtc</option>
      </select>}
      {control && camera?.qualities && selected === 'xiaomi' && <select aria-label="איכות וידאו" value={quality}
        disabled={!current || busy || (!!attempt && !playing)} onChange={event => void changeQuality(event.currentTarget.value as Quality)}>
        <option value="auto">אוטומטית</option><option value="low">חסכונית</option><option value="high">איכות גבוהה</option>
      </select>}
      {status === fault && <button type="button" onClick={fallback}>תצוגת תאימות</button>}
    </div>
    {control && camera?.move && attempt?.mode === 'xiaomi' && <div className="native-shortcut-actions" dir="ltr" role="group" aria-label="כיוון המצלמה"
      onKeyDown={event => {
        const direction = arrow[event.key];
        if (!direction) return;
        event.preventDefault();
        if (!event.repeat) void send({ kind: 'step', direction });
      }}>
      {moves.map(([direction, symbol, label]) => <button key={direction} type="button" disabled={!current || !playing || busy}
        aria-label={label} onClick={() => void send({ kind: 'step', direction })}>{symbol}</button>)}
    </div>}
  </section>;
}
