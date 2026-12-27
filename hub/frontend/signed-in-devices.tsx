import { useState } from 'react';
import { usePolling } from '../../shared/ui/react/usePolling.ts';
import { gatewayDevice } from './gateway-view.ts';
import type { Ask } from '../../shared/ui/react/useConfirmation.tsx';
import { readDevices, refreshTime, removeDevice } from './system-client.ts';
import type { SignedInDevice } from './system-client.ts';

const paths = { local: 'חיבור מקומי', remote: 'חיבור מרחוק' };
const moment = (value: string) => new Date(value).toLocaleString('he-IL', { dateStyle: 'short', timeStyle: 'short' });
const name = (entry: SignedInDevice) => entry.device ?? 'דפדפן שלא זוהה';
/** A page that is open asks for its status every few seconds. */
const inUse = (entry: SignedInDevice) => entry.lastUsedAt !== null && Date.now() - Date.parse(entry.lastUsedAt) < 60000;

function Device({
  entry,
  busy,
  own,
  remove,
}: {
  entry: SignedInDevice;
  busy: boolean;
  own: boolean;
  remove: () => void;
}) {
  return (
    <li className="signed-in-device">
      <div>
        <strong>
          <bdi>{name(entry)}</bdi>
          {own && ' (המכשיר הזה)'}
        </strong>
        <div>
          {[
            inUse(entry) ? 'בשימוש כעת' : entry.lastUsedAt ? 'שימוש אחרון ' + moment(entry.lastUsedAt) : null,
            entry.path ? paths[entry.path] : 'החיבור שלו אינו מוגדר כעת',
          ]
            .filter(Boolean)
            .join(' · ')}
        </div>
        <div>
          חשבון <bdi>{entry.account}</bdi> ·{' '}
          {entry.address === '127.0.0.1' ? (
            'המחשב שמריץ את HomeHub'
          ) : (
            <>
              כתובת <bdi dir="ltr">{entry.address}</bdi>
            </>
          )}
        </div>
        {(entry.signedInAt || !entry.remembered) && (
          <div>
            {[entry.signedInAt && 'התחבר ' + moment(entry.signedInAt), !entry.remembered && 'כניסה זמנית']
              .filter(Boolean)
              .join(' · ')}
          </div>
        )}
      </div>
      <button className="button" type="button" disabled={busy} aria-label={'הסר את ' + name(entry)} onClick={remove}>
        הסר
      </button>
    </li>
  );
}

/** The browsers that are signed in to this computer's gateway, each with its own removal. */
export function SignedInDevices({ ask }: { ask: Ask }) {
  const reading = usePolling(readDevices, refreshTime);
  const [busy, setBusy] = useState<string>();
  const [removed, setRemoved] = useState<readonly string[]>([]);
  const [failure, setFailure] = useState('');
  const devices = reading.value?.filter(entry => !removed.includes(entry.id));

  async function remove(entry: SignedInDevice) {
    const own = entry.id === gatewayDevice();
    if (
      !(await ask(
        'להסיר את ' +
          name(entry) +
          (own ? ', המכשיר שבו אתם משתמשים כעת' : '') +
          '? המכשיר ינותק מיד, וכניסה נוספת תדרוש את מפתח הגישה.',
      ))
    )
      return;
    setBusy(entry.id);
    setFailure('');
    if (own) {
      // The answer is cut off together with the login. The home page shows which of the two it is now.
      await removeDevice(entry.id).catch(() => {});
      return location.replace('/');
    }
    try {
      await removeDevice(entry.id);
      setRemoved(current => [...current, entry.id]);
    } catch {
      setFailure('ההסרה לא אומתה. אם המכשיר עדיין מופיע ברשימה, נסו שוב.');
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <section className="system-panel" aria-labelledby="devices-title">
      <h2 id="devices-title">מכשירים מחוברים</h2>
      {failure && <p role="alert">{failure}</p>}
      {reading.freshness !== 'current' && reading.freshness !== 'refreshing' && (
        <p className="system-freshness" role="status">
          {reading.freshness === 'loading'
            ? 'טוען נתונים…'
            : devices
              ? 'הנתונים המוצגים ישנים.'
              : 'הנתונים אינם זמינים כרגע.'}
        </p>
      )}
      {devices && (
        <ul className="system-feed" id="signed-in-devices">
          {!devices.length && <li>אין מכשירים שמחוברים למחשב הזה.</li>}
          {devices.map(entry => (
            <Device
              key={entry.id}
              entry={entry}
              busy={busy !== undefined}
              own={entry.id === gatewayDevice()}
              remove={() => void remove(entry)}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
