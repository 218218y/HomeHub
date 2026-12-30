// The fast videos of one camera: hours of recordings that play in less than a minute. The page orders them, and the
// computer makes them later, when nobody watches the camera.
import { createRef, useState, type RefObject } from 'react';
import { Icon } from '../../../shared/ui/react/Icon.tsx';
import { weekdayNames, weekOrder } from '../../../shared/ui/react/week.ts';
import {
  fastVideoLengths,
  mostVideos,
  pictureCount,
  picturesPerSecond,
  planSeconds,
  shortestHours,
  validHours,
  type FastVideoHours,
  type FastVideoPlan,
  type FastVideoReport,
  type FastVideoView,
} from '../fast-video-rules.mts';
import { cameraErrors } from '../public/camera-http.js';
import { localInstants, localParts } from '../public/archive-timeline-model.js';
import { mountView } from './mounted-view.tsx';

type Change =
  | ({ action: 'order' } & FastVideoHours)
  | ({ action: 'plan' } & FastVideoPlan)
  | { action: 'remove' | 'removePlan'; id: string };
type Host<Camera> = {
  /** The videos and plans that the computer has now, after a change when there is one. */
  exchange: (camera: Camera, signal: AbortSignal, change?: Change) => Promise<FastVideoReport>;
  /** The address of a finished video. */
  address: (camera: Camera, id: string) => string;
};
type Actions = {
  closed: () => void;
  change: (change: Change) => Promise<boolean>;
  play: (id: string | undefined) => void;
};
type View = {
  name: string;
  status: string;
  busy: boolean;
  canControl: boolean;
  report: FastVideoReport | undefined;
  playing: { id: string; address: string } | undefined;
  address: (id: string) => string;
};
type Shown = View & { dialog: RefObject<HTMLDialogElement | null>; actions: Actions };

const refreshMs = 4000;
const problemText = (code: string) => cameraErrors[code] ?? cameraErrors.cameraUnavailable;

export function mountFastVideos<Camera extends { name: string }>(element: HTMLElement, host: Host<Camera>) {
  const dialog = createRef<HTMLDialogElement>();
  let current: { camera: Camera; lifetime: AbortController } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const blank: Omit<View, 'name' | 'canControl' | 'address'> = {
    status: '',
    busy: false,
    report: undefined,
    playing: undefined,
  };
  const actions: Actions = {
    closed() {
      current?.lifetime.abort();
      current = undefined;
      clearTimeout(timer);
      view.update(blank);
    },
    change,
    play: id => view.update({ playing: id && current ? { id, address: host.address(current.camera, id) } : undefined }),
  };
  const view = mountView<Shown>(element, FastVideos, {
    ...blank,
    name: '',
    canControl: false,
    address: () => '',
    dialog,
    actions,
  });

  async function refresh() {
    const session = current;
    if (!session) return;
    clearTimeout(timer);
    try {
      const report = await host.exchange(session.camera, session.lifetime.signal);
      if (session === current) view.update({ report, status: '' });
    } catch (error) {
      if (session === current) view.update({ status: (error as Error).message });
    }
    if (session === current) timer = setTimeout(() => void refresh(), refreshMs);
  }

  async function change(wanted: Change) {
    const session = current;
    if (!session) return false;
    clearTimeout(timer);
    view.update({ busy: true, status: '' });
    let status = '';
    let report: FastVideoReport | undefined;
    try {
      report = await host.exchange(session.camera, session.lifetime.signal, wanted);
    } catch (error) {
      status = (error as Error).message;
    }
    if (session !== current) return false;
    view.update({ busy: false, status, ...(report && { report }) });
    timer = setTimeout(() => void refresh(), refreshMs);
    return Boolean(report);
  }

  return {
    open(camera: Camera, canControl: boolean) {
      if (dialog.current?.open) return;
      current = { camera, lifetime: new AbortController() };
      view.update({ ...blank, name: camera.name, canControl, address: id => host.address(camera, id) });
      dialog.current?.showModal();
      void refresh();
    },
    close: () => dialog.current?.close(),
  };
}

function FastVideos(props: Shown) {
  const { dialog, name, status, busy, canControl, report, playing, address, actions } = props;
  const [asking, ask] = useState<string>();
  const remove = (action: 'remove' | 'removePlan', id: string) => {
    ask(undefined);
    if (playing?.id === id) actions.play(undefined);
    void actions.change({ action, id });
  };
  return (
    <dialog
      ref={dialog}
      className="camera-edit fast-videos"
      aria-labelledby="fast-videos-title"
      onClose={() => {
        ask(undefined);
        actions.closed();
      }}
    >
      <h2 id="fast-videos-title">סרטון מהיר</h2>
      <p className="fast-videos-about">
        <bdi>{name}</bdi> · שעות של הקלטה בסרטון קצר. הסרטון נבנה מכרטיס הזיכרון ונשמר במחשב.
      </p>
      <p className="fast-videos-status" role="status">
        {status}
      </p>
      <div className="camera-settings-scroll">
        {playing && <Player key={playing.id} address={playing.address} close={() => actions.play(undefined)} />}
        {canControl && <NewVideo busy={busy} change={actions.change} />}
        {report && report.plans.length > 0 && (
          <section className="fast-video-list" aria-label="תזמונים קבועים">
            <h3>
              <Icon name="calendar" />
              תזמונים קבועים
            </h3>
            {report.videos.length >= mostVideos && (
              <small>נשמרו כבר {mostVideos} סרטונים. מחקו ישנים כדי שהתזמון ימשיך להכין חדשים.</small>
            )}
            <ul>
              {report.plans.map(plan => (
                <li key={plan.id}>
                  <div className="fast-video-copy">
                    <strong>{daysText(plan.days)}</strong>
                    <span>
                      <bdi dir="ltr">
                        {plan.from}–{plan.to}
                      </bdi>{' '}
                      · סרטון של {plan.length} שניות
                    </span>
                  </div>
                  {canControl && (
                    <Remove
                      label="מחיקת התזמון"
                      asking={asking === plan.id}
                      busy={busy}
                      ask={open => ask(open ? plan.id : undefined)}
                      agree={() => remove('removePlan', plan.id)}
                    />
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}
        <section className="fast-video-list" aria-label="הסרטונים">
          <h3>
            <Icon name="fast-forward" />
            הסרטונים
          </h3>
          {report?.videos.length ? (
            <ul>
              {report.videos.map(video => (
                <li key={video.id} data-state={video.state}>
                  <VideoCopy video={video} />
                  <div className="fast-video-actions">
                    {video.state === 'ready' && asking !== video.id && (
                      <>
                        <button
                          type="button"
                          className="button primary"
                          aria-pressed={playing?.id === video.id}
                          onClick={() => actions.play(video.id)}
                        >
                          <Icon name="play" />
                          ניגון
                        </button>
                        <a
                          className="icon-button"
                          href={address(video.id) + '?download=1'}
                          download=""
                          aria-label="הורדת הסרטון"
                          title="הורדת הסרטון"
                        >
                          <Icon name="download" />
                        </a>
                      </>
                    )}
                    {canControl && (
                      <Remove
                        label={video.state === 'ready' ? 'מחיקת הסרטון' : 'ביטול הסרטון'}
                        asking={asking === video.id}
                        busy={busy}
                        ask={open => ask(open ? video.id : undefined)}
                        agree={() => remove('remove', video.id)}
                      />
                    )}
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="fast-videos-empty">{report ? 'עדיין אין סרטונים למצלמה הזאת.' : 'טוען…'}</p>
          )}
        </section>
      </div>
      <form method="dialog" className="camera-edit-actions">
        <button type="submit" className="button primary">
          סגירה
        </button>
      </form>
    </dialog>
  );
}

const show = (element: HTMLVideoElement | null) => element?.scrollIntoView({ block: 'nearest' });

function Player({ address, close }: { address: string; close: () => void }) {
  const [failed, fail] = useState(false);
  return (
    <section className="fast-video-player" aria-label="ניגון הסרטון">
      <video src={address} controls autoPlay playsInline muted onError={() => fail(true)} ref={show} />
      {failed && <p role="alert">הדפדפן לא הצליח לנגן את הסרטון. אפשר להוריד אותו ולפתוח בנגן אחר.</p>}
      <button type="button" className="button" onClick={close}>
        סגירת הנגן
      </button>
    </section>
  );
}

function Remove({
  label,
  asking,
  busy,
  ask,
  agree,
}: {
  label: string;
  asking: boolean;
  busy: boolean;
  ask: (open: boolean) => void;
  agree: () => void;
}) {
  if (!asking)
    return (
      <button type="button" className="icon-button" aria-label={label} title={label} onClick={() => ask(true)}>
        <Icon name="trash" />
      </button>
    );
  return (
    <span className="fast-video-remove" role="group" aria-label={label}>
      <button type="button" className="button" onClick={() => ask(false)}>
        השארה
      </button>
      <button type="button" className="button camera-card-danger" disabled={busy} onClick={agree}>
        {label}
      </button>
    </span>
  );
}

const dateText = new Intl.DateTimeFormat('he-IL', {
  timeZone: 'Asia/Jerusalem',
  weekday: 'short',
  day: 'numeric',
  month: 'numeric',
});
const clock = (seconds: number) => localParts(seconds).time.slice(0, 5);
const megabytes = new Intl.NumberFormat('he-IL', { maximumFractionDigits: 0 });

function VideoCopy({ video }: { video: FastVideoView }) {
  const { from, to, state, progress, seconds, length, bytes, problem, planned } = video;
  const oneDay = localParts(from).date === localParts(to).date;
  const part = Math.floor(progress * 100);
  return (
    <div className="fast-video-copy">
      <strong>
        {dateText.format(from * 1000)}{' '}
        {oneDay ? (
          <bdi dir="ltr">
            {clock(from)}–{clock(to)}
          </bdi>
        ) : (
          <>
            <bdi dir="ltr">{clock(from)}</bdi> עד {dateText.format(to * 1000)} <bdi dir="ltr">{clock(to)}</bdi>
          </>
        )}
      </strong>
      <span>
        {planned && 'לפי תזמון · '}
        {state === 'ready' &&
          `${Math.max(1, Math.round(seconds))} שניות · ${megabytes.format(bytes / 1048576)} מגה־בייט`}
        {state === 'scheduled' && `ייבנה אחרי שהשעות יסתיימו · ${length} שניות`}
        {state === 'waiting' && !problem && 'ממתין בתור'}
        {state === 'working' && `נבנה עכשיו · ${part}%`}
        {problem && problemText(problem)}
      </span>
      {state === 'working' && <progress max={100} value={part} aria-label="התקדמות בניית הסרטון" />}
    </div>
  );
}

const everyDay = weekOrder.length;
function daysText(days: number[]) {
  if (days.length === everyDay) return 'כל יום';
  return (
    'ימים ' +
    weekOrder
      .filter(day => days.includes(day))
      .map(day => weekdayNames[day])
      .join(', ')
  );
}

/** "24 דקות", for the time that one second of the video shows. */
function spanText(seconds: number) {
  if (seconds < 90) return `${Math.round(seconds)} שניות`;
  if (seconds < 120 * 60) return `${Math.round(seconds / 60)} דקות`;
  return `${(seconds / 3600).toFixed(1).replace('.0', '')} שעות`;
}

const recent = [
  { label: 'השעה האחרונה', hours: 1 },
  { label: '6 שעות אחרונות', hours: 6 },
  { label: 'היממה האחרונה', hours: 24 },
];
const field = (seconds: number) => {
  const { date, time } = localParts(seconds);
  return date + 'T' + time.slice(0, 5);
};
const instant = (value: string) => localInstants(value.slice(0, 10), value.slice(11, 16))[0] ?? NaN;

function NewVideo({ busy, change }: { busy: boolean; change: Actions['change'] }) {
  const [repeats, setRepeats] = useState(false);
  const [length, setLength] = useState(30);
  const [hours, setHours] = useState(() => {
    const to = Math.floor(Date.now() / 60000) * 60;
    return { from: field(to - 6 * 3600), to: field(to) };
  });
  const [plan, setPlan] = useState({ days: weekOrder, from: '08:00', to: '18:00' });
  const order = { from: instant(hours.from), to: instant(hours.to), length };
  const seconds = repeats ? (plan.from && plan.to ? planSeconds(plan.from, plan.to) : NaN) : order.to - order.from;
  const pictures = pictureCount(seconds, length);
  const valid = repeats
    ? plan.days.length > 0 && seconds >= shortestHours
    : validHours(order, Date.now() / 1000) && pictures > 0;
  return (
    <form
      className="fast-video-new"
      aria-label="סרטון חדש"
      onSubmit={event => {
        event.preventDefault();
        if (busy || !valid) return;
        void change(repeats ? { action: 'plan', ...plan, length } : { action: 'order', ...order });
      }}
    >
      <Choice
        label="סוג הסרטון"
        options={[
          { value: false, text: 'שעות שאבחר' },
          { value: true, text: 'קבוע לפי ימים' },
        ]}
        value={repeats}
        choose={setRepeats}
      />
      {repeats ? (
        <>
          <div className="fast-video-days" role="group" aria-label="ימים">
            {weekOrder.map(day => (
              <button
                key={day}
                type="button"
                className={chosenClass(plan.days.includes(day))}
                aria-pressed={plan.days.includes(day)}
                onClick={() =>
                  setPlan({
                    ...plan,
                    days: plan.days.includes(day) ? plan.days.filter(item => item !== day) : [...plan.days, day],
                  })
                }
              >
                {weekdayNames[day]}
              </button>
            ))}
          </div>
          <div className="surveillance-hours">
            <TimeField label="משעה" type="time" value={plan.from} set={from => setPlan({ ...plan, from })} />
            <TimeField label="עד שעה" type="time" value={plan.to} set={to => setPlan({ ...plan, to })} />
          </div>
        </>
      ) : (
        <>
          <div className="fast-video-recent" role="group" aria-label="בחירה מהירה">
            {recent.map(({ label, hours: back }) => (
              <button
                key={back}
                type="button"
                className="button"
                onClick={() => {
                  const to = Math.floor(Date.now() / 60000) * 60;
                  setHours({ from: field(to - back * 3600), to: field(to) });
                }}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="surveillance-hours fast-video-moments">
            <TimeField label="מ־" type="datetime-local" value={hours.from} set={from => setHours({ ...hours, from })} />
            <TimeField label="עד" type="datetime-local" value={hours.to} set={to => setHours({ ...hours, to })} />
          </div>
        </>
      )}
      <Choice
        label="אורך הסרטון"
        options={fastVideoLengths.map(value => ({ value, text: `${value} שניות` }))}
        value={length}
        choose={setLength}
      />
      <small>
        {valid
          ? `כל שנייה בסרטון תראה ${spanText((seconds * picturesPerSecond) / pictures)}.` +
            (repeats || order.to * 1000 > Date.now() ? ' הסרטון ייבנה אחרי שהשעות יסתיימו.' : '')
          : repeats && !plan.days.length
            ? 'בחרו לפחות יום אחד.'
            : 'בחרו לפחות 10 דקות ולא יותר משבוע.'}
      </small>
      <button type="submit" className="button primary" disabled={busy || !valid}>
        {repeats ? 'שמירת התזמון' : 'הכנת הסרטון'}
      </button>
    </form>
  );
}

function TimeField({
  label,
  type,
  value,
  set,
}: {
  label: string;
  type: 'time' | 'datetime-local';
  value: string;
  set: (value: string) => void;
}) {
  return (
    <label>
      {label}
      <input required type={type} dir="ltr" value={value} onChange={event => set(event.currentTarget.value)} />
    </label>
  );
}

const chosenClass = (chosen: boolean) => (chosen ? 'button primary' : 'button');

function Choice<Value extends string | number | boolean>({
  label,
  options,
  value,
  choose,
}: {
  label: string;
  options: { value: Value; text: string }[];
  value: Value;
  choose: (value: Value) => void;
}) {
  return (
    <div className="fast-video-choice" role="group" aria-label={label}>
      {options.map(option => (
        <button
          key={String(option.value)}
          type="button"
          className={chosenClass(option.value === value)}
          aria-pressed={option.value === value}
          onClick={() => choose(option.value)}
        >
          {option.text}
        </button>
      ))}
    </div>
  );
}
