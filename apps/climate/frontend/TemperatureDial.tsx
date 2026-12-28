// The target temperature of an air conditioner: its arc, which can be pulled, and one step at each side.
import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { Minus, Plus } from 'lucide-react';
import type { Action, Device } from './api';
import { coldest, dialBox, hottest, isTarget, pulledTarget, targetAt, targetPart, targetPoint } from './dial';

/** The target in the direction in which the pointer stands from the middle of the arc. */
function pointedTarget(event: PointerEvent<HTMLElement>) {
  const box = event.currentTarget.getBoundingClientRect();
  return targetAt(
    ((event.clientX - box.left) / box.width) * dialBox.width,
    ((event.clientY - box.top) / box.height) * dialBox.height,
  );
}

type Pull = {
  pointer: number;
  target: number;
  /** Where the grip was taken. A press that does not leave this place changes nothing. */
  rest?: { x: number; y: number } | undefined;
};

/**
 * The target while a pointer holds the arc. It is sent once, when the pointer lets go, and stays in sight until the
 * command ends. A touch that turns out to scroll the page is cancelled by the browser and sends nothing.
 */
function useArcPull({
  value,
  disabled,
  pending,
  commit,
}: {
  value: number | undefined;
  disabled: boolean;
  pending: boolean;
  commit: (target: number) => void;
}) {
  const [draft, setDraft] = useState<number>();
  const [pulling, setPulling] = useState(false);
  const pull = useRef<Pull>(undefined);
  const release = () => {
    pull.current = undefined;
    setPulling(false);
  };
  useEffect(() => {
    if (pull.current && disabled) release();
    if (!pull.current && !pending) setDraft(undefined);
  }, [disabled, pending]);
  const follow = (event: PointerEvent<HTMLElement>) => {
    const held = pull.current;
    if (held?.pointer !== event.pointerId) return undefined;
    if (held.rest && Math.hypot(event.clientX - held.rest.x, event.clientY - held.rest.y) < 4) return held.target;
    held.rest = undefined;
    return (held.target = pulledTarget(held.target, pointedTarget(event)));
  };
  return {
    draft,
    pulling,
    handlers: {
      onPointerDown(event: PointerEvent<HTMLElement>) {
        if (disabled || value === undefined || pull.current || event.button !== 0 || !event.isPrimary) return;
        const grip = event.target instanceof Element && event.target.matches('.arc-grip');
        pull.current = grip
          ? { pointer: event.pointerId, target: value, rest: { x: event.clientX, y: event.clientY } }
          : { pointer: event.pointerId, target: pointedTarget(event) };
        event.currentTarget.setPointerCapture(event.pointerId);
      },
      onPointerMove(event: PointerEvent<HTMLElement>) {
        const target = follow(event);
        if (target === undefined) return;
        setPulling(true);
        setDraft(target);
      },
      onPointerUp(event: PointerEvent<HTMLElement>) {
        const target = follow(event);
        if (target === undefined) return;
        release();
        setDraft(target === value ? undefined : target);
        if (target !== value) commit(target);
      },
      onPointerCancel(event: PointerEvent<HTMLElement>) {
        if (pull.current?.pointer !== event.pointerId) return;
        release();
        setDraft(undefined);
      },
    },
  };
}

const arc = 'M23.8 144A88 88 0 1 1 176.2 144';

function TemperatureArc({
  target,
  movable,
  pulling,
  handlers,
}: {
  target: number | undefined;
  movable: boolean;
  pulling: boolean;
  handlers: ReturnType<typeof useArcPull>['handlers'];
}) {
  const point = target === undefined ? undefined : targetPoint(target);
  return (
    <div className="temperature-arc" aria-hidden="true" data-movable={movable} data-pulling={pulling} {...handlers}>
      <svg viewBox={`0 0 ${dialBox.width} ${dialBox.height}`}>
        <path d={arc} />
        {target !== undefined && point && (
          <>
            <path className="arc-value" d={arc} pathLength={1} strokeDasharray={`${targetPart(target)} 2`} />
            <circle cx={point.x} cy={point.y} r={8} />
          </>
        )}
        {movable && <path className="arc-reach" d={arc} />}
      </svg>
      {movable && point && (
        <span
          className="arc-grip"
          style={{ left: `${(point.x / dialBox.width) * 100}%`, top: `${(point.y / dialBox.height) * 100}%` }}
        />
      )}
    </div>
  );
}

/** The target inside its arc. `children` stands in the opening of the arc. */
export function TemperatureDial({
  device,
  disabled,
  pending,
  control,
  open,
  children,
}: {
  device: Device;
  disabled: boolean;
  pending: boolean;
  control: (action: Action) => void;
  open?: (() => void) | undefined;
  children: ReactNode;
}) {
  const { temperature, fahrenheit } = device.state;
  const adjustable = device.capabilities.includes('temperature') && !fahrenheit;
  const value = adjustable && isTarget(temperature) ? temperature : undefined;
  const { draft, pulling, handlers } = useArcPull({
    value,
    disabled,
    pending,
    commit: target => control({ temperature: target }),
  });
  const shown = draft ?? (typeof temperature === 'number' ? temperature : undefined);
  const reading = (
    <>
      <small dir="rtl">טמפרטורת יעד</small>
      <bdi>
        {shown === undefined ? (
          '—'
        ) : (
          <>
            {shown}
            <span className="temperature-unit">{fahrenheit ? '°F' : '°'}</span>
          </>
        )}
      </bdi>
    </>
  );
  const step = (change: 1 | -1) =>
    adjustable && (
      <button
        type="button"
        className="temperature-step"
        disabled={disabled || value === undefined || value === (change > 0 ? hottest : coldest)}
        onClick={() => {
          if (value !== undefined) control({ temperature: value + change });
        }}
        aria-label={change > 0 ? 'העלאת טמפרטורה' : 'הורדת טמפרטורה'}
      >
        {change > 0 ? <Plus size={22} /> : <Minus size={22} />}
      </button>
    );
  return (
    <div className="setpoint" role="group" dir="ltr" aria-label={`טמפרטורת יעד · ${device.name}`}>
      {step(-1)}
      <div className="temperature-dial">
        <TemperatureArc
          target={draft ?? value}
          movable={!disabled && value !== undefined}
          pulling={pulling}
          handlers={handlers}
        />
        {open ? (
          <button type="button" className="temperature" onClick={open}>
            {reading}
          </button>
        ) : (
          <div className="temperature">{reading}</div>
        )}
        <div className="dial-status" dir="rtl">
          {children}
        </div>
      </div>
      {step(1)}
    </div>
  );
}
