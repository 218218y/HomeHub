import { useCallback, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import {
  commandVerified,
  decodeCard,
  lightingChannels,
  validTarget,
  type Action,
  type Card,
  type Control,
  type Target,
} from './native-shortcut-contract.mts';
import { Icon } from '../../shared/ui/react/Icon.tsx';
import { request } from './shortcut-request.mts';
import { pageRole, refusedRequest, subscribePageRole } from '../../shared/ui/react/device-client.ts';
import { airQuality, airQualityLabels } from '../../shared/ui/react/air-quality.mts';
import { climateTone } from '../../shared/ui/react/climate-mode.mts';
import { LightChannel } from './shortcut-light-channel.tsx';
import { useHeldPress, usePageVisible, useSeenReading } from './shortcut-reading.ts';
import {
  ShortcutHeading,
  ShortcutReading,
  ShortcutUnavailable,
  useShortcutNotice,
  type ShortcutFrame,
} from './shortcut-presentation.tsx';

function DeviceAction({
  item,
  allowed,
  compact = false,
  children,
  apply,
}: {
  item: Control;
  allowed: boolean;
  /** Only the icon is drawn, for a place that is too narrow for the words. */
  compact?: boolean;
  children?: ReactNode;
  apply: (action: Action) => void;
}) {
  const power = item.field.endsWith('power');
  return (
    <button
      type="button"
      disabled={!allowed}
      aria-pressed={item.selected}
      aria-label={item.label}
      title={compact || children ? item.label : undefined}
      data-action={power ? 'power' : item.field}
      data-compact={compact || undefined}
      onClick={() => apply({ field: item.field, value: item.value })}
    >
      {power && <Icon name="power" />}
      {!compact && (children ?? item.label)}
    </button>
  );
}

const steps = [
  ['−', 'הורדת טמפרטורה', -1],
  ['+', 'העלאת טמפרטורה', 1],
] as const;

/** Both steps keep their place at the ends of the range, so a repeated tap never lands on the other one. */
function TemperatureSteps({ card, allowed, apply }: { card: Card; allowed: boolean; apply: (action: Action) => void }) {
  const options = card.controls.filter(item => item.field === 'temperature');
  if (!options.length) return null;
  return (
    <div className="shortcut-segments" role="group" aria-label="טמפרטורת יעד">
      {steps.map(([sign, label, step]) => {
        const item = options.find(option => Math.sign(Number(option.value) - Number(card.reading.value)) === step);
        return (
          <DeviceAction
            key={sign}
            item={item ?? { field: 'temperature', value: 0, label }}
            allowed={allowed && item !== undefined}
            apply={apply}
          >
            <span aria-hidden="true">{sign}</span>
          </DeviceAction>
        );
      })}
    </div>
  );
}

function DeviceControls({
  card,
  allowed,
  sending,
  apply,
}: {
  card: Card;
  allowed: boolean;
  sending?: Action;
  apply: (action: Action) => void;
}) {
  const power = card.controls.find(item => item.field === 'power');
  const modes = card.controls.filter(item => item.field === 'mode');
  const lights = lightingChannels.flatMap(([channel, label]) => {
    const item = card.controls.find(control => control.field === channel + '_power');
    return item ? [{ item, label, field: channel + '_brightness' }] : [];
  });
  if (lights.length)
    return (
      <div className="native-shortcut-actions shortcut-lights">
        {lights.map(({ item, label, field }) => (
          <LightChannel
            key={field}
            label={label}
            on={item.selected === true}
            power={<DeviceAction item={item} allowed={allowed} compact apply={apply} />}
            range={card.ranges?.find(range => range.field === field)}
            sending={sending?.field === field ? Number(sending.value) : undefined}
            disabled={!allowed}
            commit={value => apply({ field, value })}
          />
        ))}
      </div>
    );
  if (!card.controls.length) return null;
  return (
    <div className="native-shortcut-actions">
      {power && <DeviceAction item={power} allowed={allowed} compact={modes.length > 0} apply={apply} />}
      <TemperatureSteps card={card} allowed={allowed} apply={apply} />
      {modes.length > 0 && (
        <div className="shortcut-segments" role="group" aria-label="מצב הפעלה">
          {modes.map(item => (
            <DeviceAction key={String(item.value)} item={item} allowed={allowed} apply={apply} />
          ))}
        </div>
      )}
    </div>
  );
}

export function NativeShortcut({
  frame,
  target,
  gateway,
  control,
}: {
  frame: ShortcutFrame;
  target: Target;
  gateway: boolean;
  control: boolean;
}) {
  const { app, id } = target;
  const [revision, refresh] = useState(0);
  const visible = usePageVisible();
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<Action>();
  const [notice, setNotice] = useShortcutNotice();
  const gate = useRef(false);
  const read = useCallback(
    async (signal: AbortSignal) => decodeCard({ app, id }, await request({ app, id }, gateway, signal)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- A new revision is a new reader, which starts a new read.
    [app, id, gateway, revision],
  );
  const state = useSeenReading(read, 4000, 9000, app + '/' + id, visible);
  const card = state.value;
  const role = useSyncExternalStore(subscribePageRole, pageRole);
  const offered = (!gateway || role === 'control') && control && !busy && card?.online === true && !card.busy;
  const allowed = offered && visible && state.freshness === 'current';
  const [held, press] = useHeldPress(offered && state.kept, (action: Action) => void run(action));
  async function run(action: Action) {
    if (!card || (gateway && pageRole() !== 'control') || gate.current || document.hidden) return;
    // A displayed command must still belong to the exact current observation.
    if (
      !allowed ||
      (!card.controls.some(item => item.field === action.field && item.value === action.value) &&
        !card.ranges?.some(
          item =>
            item.field === action.field &&
            typeof action.value === 'number' &&
            Number.isInteger(action.value) &&
            action.value >= item.min &&
            action.value <= item.max,
        ))
    ) {
      setNotice('הפעולה לא נשלחה. בדקו את המצב העדכני ונסו שוב.');
      return;
    }
    gate.current = true;
    setBusy(true);
    setSent(action);
    setNotice();
    try {
      const verified = commandVerified(await request({ app, id }, gateway, AbortSignal.timeout(45000), action));
      setNotice(verified ? 'הפעולה אומתה מול המכשיר.' : 'הפעולה טרם אומתה. ממתין למצב עדכני.', verified);
    } catch (error) {
      setNotice(
        refusedRequest(error) && error instanceof Error
          ? error.message
          : 'תוצאת הפעולה אינה ידועה. בדקו את מצב המכשיר לפני ניסיון נוסף.',
      );
    } finally {
      // Invalidate the old observation even on a lost response. No optimistic
      // toggle and no automatic resend of a mutation.
      refresh(value => value + 1);
      setBusy(false);
      gate.current = false;
    }
  }
  if (!validTarget(app, id)) return <ShortcutUnavailable frame={frame}>מזהה הקיצור אינו תקין.</ShortcutUnavailable>;
  if (!card)
    return (
      <ShortcutUnavailable frame={frame}>
        {state.shown === 'loading' ? 'טוען…' : 'המכשיר אינו זמין'}
      </ShortcutUnavailable>
    );
  const online = state.shown === 'current' && card.online;
  const particles = card.reading.value;
  const quality = app === 'aircare' && online && typeof particles === 'number' ? airQuality(particles) : undefined;
  return (
    <>
      <ShortcutHeading
        frame={frame}
        name={card.name}
        online={online}
        status={
          busy || held || card.busy
            ? 'מבצע…'
            : state.shown === 'refreshing'
              ? 'מרענן…'
              : online
                ? 'מחובר'
                : 'לא זמין / מידע ישן'
        }
      />
      <section
        className="native-shortcut"
        data-active={card.active}
        data-climate={app === 'climate' ? climateTone(card.online, card.active, card.mode) : undefined}
        aria-label={card.name}
      >
        <ShortcutReading
          art={app}
          {...card.reading}
          facts={app === 'lighting' && control ? [] : card.details}
          notice={notice}
        >
          {quality && (
            <span className="shortcut-quality" data-quality={quality}>
              {airQualityLabels[quality]}
            </span>
          )}
        </ShortcutReading>
        {control ? (
          <DeviceControls
            card={card}
            allowed={allowed || (offered && state.kept && !held)}
            sending={held ?? (busy || state.shown === 'refreshing' ? sent : undefined)}
            apply={press}
          />
        ) : (
          <p className="native-shortcut-notice">הרשאת צפייה בלבד</p>
        )}
      </section>
    </>
  );
}
