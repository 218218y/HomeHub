import { useEffect, useRef, useState } from 'react';
import { Icon } from '../../shared/ui/react/Icon.tsx';
import { boundedJson } from '../../shared/ui/react/bounded-json.mts';
import { shortcutFetch } from './shortcut-request.mts';
import { useHeldPress } from './shortcut-reading.ts';
import { cameraPowerPath, decodeCameraPower } from './camera-shortcut-contract.mts';

export function createCameraGroups() {
  const locks = new Set<string>();
  const listeners = new Set<() => void>();
  const cards = new Map<(group: string) => void, (group: string) => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    register(card: (group: string) => void, refresh: (group: string) => void) {
      cards.set(card, refresh);
      return () => {
        cards.delete(card);
      };
    },
    blocked(group?: string) {
      return !!group && locks.has(group);
    },
    claim(group: string) {
      if (locks.has(group)) return;
      locks.add(group);
      notify();
      return () => {
        for (const refresh of cards.values()) refresh(group);
        locks.delete(group);
        notify();
      };
    },
    stop(group: string) {
      for (const card of cards.keys()) card(group);
    },
  };
}

type Target = { id: string; group: string; name: string; off: boolean };
type Props = {
  camera: Target;
  local: string;
  gateway: boolean;
  allowed: boolean;
  /** The camera is read again, and a press waits for the answer. */
  kept: boolean;
  blocked: boolean;
  groups: ReturnType<typeof createCameraGroups>;
};

async function readPower(
  { camera, local, gateway }: Props,
  signal: AbortSignal,
  change?: { on: boolean; expected: boolean },
) {
  const path = gateway ? '/apps/camera' + cameraPowerPath(camera.id) : local + '/power';
  const body = gateway ? change : { id: camera.id, group: camera.group, kind: change ? 'change' : 'read', ...change };
  const response = await shortcutFetch(path, {
    signal,
    method: body ? 'POST' : 'GET',
    headers: {
      ...(body && { 'Content-Type': 'application/json', 'X-Camera-Action': 'power' }),
    },
    body: body && JSON.stringify(body),
  });
  const value = await boundedJson(response, signal, 4096);
  if (!response.ok)
    throw new Error(value && typeof value === 'object' && 'error' in value ? String(value.error) : 'unavailable');
  return decodeCameraPower(value);
}

export function CameraShortcutPower(props: Props) {
  const { allowed, kept, blocked, groups, camera } = props;
  const current = useRef(props);
  current.current = props;
  const dialog = useRef<HTMLDialogElement>(null);
  const operation = useRef<AbortController | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [message, setMessage] = useState('');

  useEffect(() => {
    const hide = () => {
      if (!document.hidden) return;
      operation.current?.abort();
      dialog.current?.close();
    };
    const cancel = () => {
      operation.current?.abort();
      dialog.current?.close();
    };
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', cancel);
    return () => {
      cancel();
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', cancel);
    };
  }, []);

  useEffect(() => {
    if (busy || !message) return;
    const dismiss = setTimeout(() => setMessage(''), 5000);
    return () => clearTimeout(dismiss);
  }, [busy, message]);

  async function run() {
    const modal = dialog.current;
    if (!allowed || blocked || operation.current || !modal) return;
    const release = groups.claim(camera.group);
    if (!release) return;
    const abort = new AbortController();
    operation.current = abort;
    setBusy(true);
    setMessage('בודק את מצב המתח…');
    const deadline = (ms: number) => AbortSignal.any([abort.signal, AbortSignal.timeout(ms)]);
    let sent = false;
    let on: boolean | undefined;
    try {
      const observed = await readPower(props, deadline(25000));
      abort.signal.throwIfAborted();
      if (!current.current.allowed) {
        setMessage('');
        return;
      }
      on = !observed.on;
      const confirmed = await new Promise<boolean>(resolve => {
        modal.returnValue = '';
        setPrompt(on ? 'להפעיל את המצלמה?' : 'לכבות את המצלמה? הכיבוי יפסיק את השידור מכל העדשות שלה.');
        modal.addEventListener('close', () => resolve(modal.returnValue === 'confirm'), { once: true });
        modal.showModal();
        modal.querySelector<HTMLElement>('[value=cancel]')?.focus();
      });
      if (!confirmed || abort.signal.aborted || !current.current.allowed) {
        setMessage('');
        return;
      }
      if (!on) groups.stop(camera.group);
      sent = true;
      setMessage('ממתין לאימות מצב המתח…');
      const result = await readPower(props, deadline(40000), { on, expected: observed.on });
      if (result.on !== on) throw new Error('powerUnverified');
      setMessage(on ? 'הפעלת המצלמה אומתה' : 'כיבוי המצלמה אומת');
    } catch (error) {
      if (abort.signal.aborted) return;
      if (error instanceof Error && error.message === 'cameraInUse') {
        setMessage('המצלמה בשימוש בחיבור נוסף. השהו את הצפייה שם ונסו שוב.');
      } else if (sent) {
        const observed = await readPower(props, deadline(25000)).catch(() => undefined);
        setMessage(
          observed
            ? observed.on
              ? 'המצלמה פועלת לפי הבדיקה החוזרת'
              : 'המצלמה כבויה לפי הבדיקה החוזרת'
            : 'מצב המתח לא אומת. בדקו את המצב לפני פעולה נוספת.',
        );
      } else setMessage('לא ניתן לאמת את מצב המתח');
    } finally {
      operation.current = undefined;
      release();
      setBusy(false);
    }
  }

  const [, press] = useHeldPress<void>(kept, () => void run());

  return (
    <>
      <button
        type="button"
        className="tile-button action-power"
        data-off={camera.off || undefined}
        aria-label="מתח"
        title="שינוי מצב המתח"
        disabled={!(allowed || kept) || blocked || busy}
        onClick={() => press()}
      >
        <Icon name="power" />
      </button>
      <dialog ref={dialog} className="camera-shortcut-dialog" aria-label="שינוי מצב המתח" data-no-reorder="">
        <form method="dialog">
          <p>
            {prompt} <bdi>{camera.name}</bdi>
          </p>
          <div className="native-shortcut-actions">
            <button value="cancel">ביטול</button>
            <button value="confirm">אישור</button>
          </div>
        </form>
      </dialog>
      {message && (
        <p className="camera-shortcut-power-status" role="status">
          {message}
        </p>
      )}
    </>
  );
}
