import { useCallback, useRef, useState } from 'react';
import { Icon } from '../../shared/ui/react/Icon.tsx';
import { boundedJson } from '../../shared/ui/react/device-client.ts';
import { serviceNow } from '../../shared/ui/react/service-clock.ts';
import { shortcutFetch } from './shortcut-request.mts';
import { useHeldPress, usePageVisible, useSeenReading } from './shortcut-reading.ts';
import {
  ShortcutHeading,
  ShortcutReading,
  ShortcutUnavailable,
  useShortcutNotice,
  type ShortcutFrame,
} from './shortcut-presentation.tsx';
import {
  decodeDreameShortcut,
  decodeDreameShortcutReceipt,
  dreameCommandBody,
  dreameCsrf,
  dreameIdentity,
  dreameSessionPath,
  dreameShortcutActions,
  type DreameIntent,
  type DreameKind,
  type DreameShortcutSnapshot,
} from './dreame-shortcut-contract.mts';

const label: Record<DreameKind, string> = {
  start: 'התחל ניקיון',
  pause: 'השהה ניקיון',
  resume: 'המשך ניקיון',
  dock: 'חזרה לעמדה',
  stop: 'עצירה וביטול',
};
const icons: Record<DreameKind, string> = { start: 'play', pause: 'pause', resume: 'play', dock: 'home', stop: 'stop' };
const phaseLabel = {
  idle: 'ממתין',
  docked: 'בעמדת העגינה',
  cleaning: 'מנקה',
  paused: 'ניקיון מושהה',
  returning: 'חוזר לעמדה',
  error: 'תקלה בשואב',
  stationBusy: 'פעולת תחנה',
  unknown: 'מצב לא ידוע',
};
const scopeLabel = { all: 'כל הבית', rooms: 'ניקיון חדרים', zone: 'ניקיון אזור' };

/** The large number: how far the cleaning got, or else the battery. The first fact under it says which. */
function shownReading(snapshot: DreameShortcutSnapshot) {
  const { phase, battery, cleaningTask, cleaningScope } = snapshot;
  const progress = snapshot.cleaningProgress ?? snapshot.cleaningEstimate;
  const scope = cleaningScope ? [scopeLabel[cleaningScope]] : [];
  if ((phase !== 'cleaning' && phase !== 'paused') || progress === undefined)
    return { name: 'סוללה', percent: battery, facts: battery === undefined ? scope : ['סוללה', ...scope] };
  const kind = snapshot.cleaningProgress === undefined ? 'התקדמות משוערת' : 'התקדמות';
  const name =
    cleaningTask && cleaningTask.stages > 1 ? `${kind}, שלב ${cleaningTask.stage} מתוך ${cleaningTask.stages}` : kind;
  return {
    name,
    percent: progress,
    facts: [name, ...scope, ...(battery === undefined ? [] : [`סוללה ${battery}%`])],
  };
}

const unknown = 'תוצאת הפעולה אינה ידועה. בדקו את מצב השואב לפני ניסיון נוסף.';

class RejectedRequest extends Error {}

async function exchange(url: string, signal: AbortSignal, intent?: { body: object; csrf?: string }) {
  const response = await shortcutFetch(url, {
    method: intent ? 'POST' : 'GET',
    signal,
    headers: {
      ...(intent && { 'Content-Type': 'application/json' }),
      ...(intent?.csrf && { 'x-dreame-csrf': intent.csrf }),
    },
    body: intent ? JSON.stringify(intent.body) : undefined,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw response.status < 500 ? new RejectedRequest('Dreame request rejected') : new Error('Dreame unavailable');
  }
  const payload = await boundedJson(response, 1024 * 1024);
  if (payload === null) throw new Error('Invalid Dreame reply');
  signal.throwIfAborted();
  return payload;
}

function receiptNotice(status: ReturnType<typeof decodeDreameShortcutReceipt>['status'], intent: DreameIntent) {
  const stop = intent.kind === 'stop';
  if (status === 'verified') return intent.run && !stop ? 'מצב ההשהיה של הריצה עודכן.' : 'הפעולה אומתה מול השואב.';
  if (status === 'runChanged') return 'הריצה שנבחרה כבר הסתיימה או השתנתה.';
  if (status === 'rejected' || status === 'notDispatched') return 'הפקודה נדחתה.';
  if (status === 'unknown' || status === 'stopUnconfirmed' || (stop && ['pending', 'preparing'].includes(status))) {
    return stop ? 'השואב טרם אישר עצירה. בדקו את מצבו.' : unknown;
  }
  return 'התקבלה קבלה. ממתינים לאימות מצב השואב.';
}

export function DreameShortcut({
  frame,
  id,
  gateway,
  control,
}: {
  frame: ShortcutFrame;
  id: string;
  gateway: boolean;
  control: boolean;
}) {
  const local = '/api/v1/shortcuts/dreame/' + id;
  const commands = '/apps/dreame/api/v1/commands';
  const visible = usePageVisible();
  const [revision, refresh] = useState(0);
  const [pending, setPending] = useState({ command: false, stop: false });
  const [notice, setNotice] = useShortcutNotice();
  const dispatch = useRef({ command: false, stop: false, sequence: 0 });

  const read = useCallback(
    async (signal: AbortSignal) => {
      if (!dreameIdentity(id)) throw new Error('Dreame shortcut inactive');
      const payload = await exchange(gateway ? '/apps/dreame' + dreameSessionPath(id) : local, signal);
      const snapshot = decodeDreameShortcut(id, payload);
      return { snapshot, csrf: gateway && control && snapshot ? dreameCsrf(payload) : undefined };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- A new revision is a new reader, which starts a new read.
    [id, local, gateway, control, revision],
  );
  const observation = useSeenReading(read, 4000, 9000, id, visible);
  const snapshot = observation.value?.snapshot;
  const actions = snapshot ? dreameShortcutActions(snapshot) : [];
  const current = observation.freshness === 'current';
  const [held, press] = useHeldPress(observation.kept, (kind: DreameKind) => void run(kind));

  async function run(kind: DreameKind) {
    const stop = kind === 'stop';
    const channel = stop ? 'stop' : 'command';
    if (
      !control ||
      document.hidden ||
      !snapshot ||
      dispatch.current.stop ||
      (!stop && dispatch.current.command) ||
      (gateway && !observation.value?.csrf)
    )
      return;
    if (!current || !actions.includes(kind)) {
      setNotice('הפקודה לא נשלחה. בדקו את המצב העדכני ונסו שוב.');
      return;
    }
    const attempt: DreameIntent = {
      id: crypto.randomUUID(),
      issuedAt: serviceNow(),
      kind,
      ...(snapshot.sharedRun && !snapshot.sharedRun.mapHold && { run: snapshot.sharedRun.id }),
    };
    const sequence = ++dispatch.current.sequence;
    const show = (value: string, done = false) => {
      if (sequence === dispatch.current.sequence) setNotice(value, done);
    };
    const showReceipt = ({ status }: ReturnType<typeof decodeDreameShortcutReceipt>) =>
      show(receiptNotice(status, attempt), status === 'verified');
    dispatch.current[channel] = true;
    setPending(current => ({ ...current, [channel]: true }));
    setNotice();
    try {
      const reader = await exchange(gateway ? commands : local, AbortSignal.timeout(55000), {
        body: gateway ? dreameCommandBody(id, attempt) : attempt,
        csrf: observation.value?.csrf,
      });
      showReceipt(decodeDreameShortcutReceipt(attempt.id, reader));
    } catch (error) {
      if (error instanceof RejectedRequest) show('הפקודה נדחתה.');
      else {
        const path = gateway ? commands + '/' + attempt.id : local + '/receipts/' + attempt.id;
        const receipt = await exchange(path, AbortSignal.timeout(5000))
          .then(payload => decodeDreameShortcutReceipt(attempt.id, payload))
          .catch(() => undefined);
        if (receipt) showReceipt(receipt);
        else show(stop ? 'השואב טרם אישר עצירה. בדקו את מצבו.' : unknown);
      }
    } finally {
      refresh(value => value + 1);
      setPending(current => ({ ...current, [channel]: false }));
      dispatch.current[channel] = false;
    }
  }

  if (!snapshot) {
    const message =
      observation.shown === 'current'
        ? 'השואב אינו מחובר כשואב הפעיל'
        : ['loading', 'refreshing'].includes(observation.shown)
          ? 'טוען…'
          : 'מצב השואב אינו זמין';
    return <ShortcutUnavailable frame={frame}>{message}</ShortcutUnavailable>;
  }
  const online = observation.shown === 'current' && snapshot.connection === 'online';
  const reading = shownReading(snapshot);
  return (
    <>
      <ShortcutHeading
        frame={frame}
        name={snapshot.device.name}
        online={online}
        status={
          pending.command || pending.stop || held
            ? 'מבצע…'
            : observation.shown === 'refreshing'
              ? 'מרענן…'
              : online
                ? 'מחובר'
                : 'מצב אחרון'
        }
      />
      <section className="native-shortcut" aria-label={snapshot.device.name}>
        <ShortcutReading
          art="vacuum"
          label={phaseLabel[snapshot.phase]}
          value={reading.percent ?? '—'}
          unit={reading.percent === undefined ? undefined : '%'}
          facts={reading.facts}
          notice={notice}
        >
          {reading.percent !== undefined && (
            <meter className="shortcut-battery" min={0} max={100} value={reading.percent} aria-label={reading.name} />
          )}
        </ShortcutReading>
        {control && snapshot.coordinationArmed && !snapshot.sharedRun && !snapshot.workActive && (
          <p className="native-shortcut-notice">התחלת ניקוי מתואם זמינה במסך השואב.</p>
        )}
        {!control ? (
          <p className="native-shortcut-notice">הרשאת צפייה בלבד</p>
        ) : (
          actions.length > 0 && (
            <div className="native-shortcut-actions">
              {actions.map(kind => (
                <button
                  key={kind}
                  type="button"
                  data-tone={kind === 'stop' ? 'danger' : kind === 'dock' ? undefined : 'primary'}
                  disabled={
                    observation.shown !== 'current' ||
                    held !== undefined ||
                    pending.stop ||
                    (kind !== 'stop' && pending.command)
                  }
                  onClick={() => press(kind)}
                >
                  <Icon name={icons[kind]} />
                  {label[kind]}
                </button>
              ))}
            </div>
          )
        )}
      </section>
    </>
  );
}
