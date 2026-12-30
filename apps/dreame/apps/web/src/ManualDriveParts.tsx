// The parts of the manual drive window. The decisions and the commands are in useManualDrive.ts.
import {
  ArrowDown,
  ArrowUp,
  Camera,
  House,
  LogOut,
  MapPin,
  RotateCcw,
  RotateCw,
  ScanLine,
  Square,
  Video,
} from 'lucide-react';
import { Modal } from './Modal';
import { driveKeys, type Direction, type Drive, type TaskNotice } from './useManualDrive';

const directions = [
  ['forward', ArrowUp],
  ['left', RotateCcw],
  ['right', RotateCw],
  ['reverse', ArrowDown],
] as const satisfies readonly (readonly [Direction, unknown])[];

export type CameraView = 'video' | 'photos';
type CameraSwitch = {
  views: readonly CameraView[];
  view: CameraView | undefined;
  setView: (view: CameraView | undefined) => void;
};
const cameraButtons = { video: ['robotVideo', Video], photos: ['robotPhotos', Camera] } as const;

export function TargetTools({ drive, camera }: { drive: Drive; camera?: CameraSwitch }) {
  const {
    messages,
    goToAvailable,
    navigation: { picking, canPick, togglePicking, target },
    atDock,
    leaveDockAvailable,
    leaveEnabled,
    sendLeave,
    dockEnabled,
    sendDock,
    sendTarget,
    cleanEnabled,
    cleanHere,
  } = drive;
  return (
    <div className="drive-target-tools">
      {camera?.views.map(view => {
        const [label, Icon] = cameraButtons[view];
        const shown = camera.view === view;
        return (
          <button
            key={view}
            type="button"
            className="icon-button"
            aria-label={drive.t(label)}
            title={drive.t(label)}
            aria-pressed={shown}
            onClick={() => camera.setView(shown ? undefined : view)}
          >
            <Icon size={19} aria-hidden="true" />
          </button>
        );
      })}
      <button
        type="button"
        className="icon-button"
        aria-label={messages.target}
        title={goToAvailable ? messages.target : messages.targetDisabled}
        aria-pressed={picking}
        disabled={!canPick}
        onClick={togglePicking}
      >
        <MapPin size={19} />
      </button>
      {!picking && (
        <button
          type="button"
          className="icon-button"
          aria-label={messages.cleanHere}
          title={messages.cleanHereHint}
          disabled={!cleanEnabled}
          onClick={() => void cleanHere()}
        >
          <ScanLine size={19} aria-hidden="true" />
        </button>
      )}
      {atDock ? (
        leaveDockAvailable && (
          <button
            type="button"
            className="icon-button"
            aria-label={messages.depart}
            title={messages.departHint}
            disabled={!leaveEnabled}
            onClick={() => void sendLeave()}
          >
            <LogOut size={19} />
          </button>
        )
      ) : (
        <button
          type="button"
          className="icon-button"
          aria-label={messages.dock}
          title={messages.dock}
          disabled={!dockEnabled}
          onClick={() => void sendDock()}
        >
          <House size={19} />
        </button>
      )}
      {picking && target && (
        <button type="button" className="primary-button" disabled={!canPick} onClick={() => void sendTarget()}>
          {messages.sendTarget}
        </button>
      )}
    </div>
  );
}

export function DockActions({ drive }: { drive: Drive }) {
  const { atDock, leaveDockAvailable, messages, leaveEnabled, sendLeave, dockEnabled, sendDock } = drive;
  return (
    <div className="drive-header-actions">
      {atDock ? (
        leaveDockAvailable && (
          <button
            type="button"
            className="icon-button"
            aria-label={messages.depart}
            title={messages.departHint}
            disabled={!leaveEnabled}
            onClick={() => void sendLeave()}
          >
            <LogOut size={17} />
          </button>
        )
      ) : (
        <button
          type="button"
          className="icon-button"
          aria-label={messages.dock}
          title={messages.dock}
          disabled={!dockEnabled}
          onClick={() => void sendDock()}
        >
          <House size={17} />
        </button>
      )}
    </div>
  );
}

export function RecoveryDialog({ drive }: { drive: Drive }) {
  const { messages, setConfirmation, confirmation, verifyDock, online } = drive;
  return (
    <Modal title={messages.recoveryTitle} closeLabel={messages.close} close={() => setConfirmation(null)}>
      <ol className="drive-recovery-steps">
        {messages.recoverySteps.map(step => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      <p>{messages.readOnly}</p>
      <label className="drive-recovery-confirm">
        <input
          type="checkbox"
          checked={confirmation === true}
          onChange={event => setConfirmation(event.target.checked)}
        />
        {messages.confirmDock}
      </label>
      <div className="drive-recovery-actions">
        <button type="button" className="secondary-button" onClick={() => setConfirmation(null)}>
          {messages.cancel}
        </button>
        <button
          type="button"
          className="primary-button"
          onClick={() => void verifyDock()}
          disabled={!confirmation || !online}
        >
          {messages.confirmCheck}
        </button>
      </div>
    </Modal>
  );
}

const quietTasks: ReadonlySet<TaskNotice> = new Set(['settling', 'locating', 'dryingStop']);

export function DriveMessages({ drive, video }: { drive: Drive; video: boolean }) {
  const {
    messages,
    steeringBlocked,
    reverseAvailable,
    dockNotice,
    leaveNotice,
    leaveReason,
    t,
    navigationStatus,
    navigation,
    navBlocked,
    state,
    armReason,
    taskNotice,
    stopDryingAndLeave,
  } = drive;
  return (
    <div className="drive-console-copy">
      <p className="drive-instructions">{messages.instructions}</p>
      {video && <p className="drive-instructions">{messages.videoWithoutSuction}</p>}
      {steeringBlocked && <p className="drive-instructions">{messages.steeringBlocked}</p>}
      {!steeringBlocked && !reverseAvailable && <p className="drive-instructions">{messages.reverseUnavailable}</p>}
      {dockNotice && (
        <p className="drive-target-status" role={dockNotice === 'dockUnknown' ? 'alert' : 'status'}>
          {messages[dockNotice]}
        </p>
      )}
      {leaveNotice && (
        <p
          className="drive-target-status"
          role={
            leaveNotice === 'leaveRefused' || leaveNotice === 'leaveUnknown' || leaveNotice === 'leaveStayed'
              ? 'alert'
              : 'status'
          }
        >
          {leaveNotice === 'leaveRefused' && leaveReason ? t(leaveReason) : messages[leaveNotice]}
        </p>
      )}
      {taskNotice && (
        <p className="drive-target-status" role={quietTasks.has(taskNotice) ? 'status' : 'alert'}>
          {messages[taskNotice]}
        </p>
      )}
      {taskNotice === 'dryingAsk' && (
        <button type="button" className="secondary-button" onClick={() => void stopDryingAndLeave()}>
          {messages.dryingLeave}
        </button>
      )}
      {navigationStatus && (
        <p
          className="drive-target-status"
          role={navigation.state === 'navigationUnknown' ? 'alert' : 'status'}
          data-uncertain={navigation.state === 'navigationUnknown'}
        >
          {navigationStatus}
        </p>
      )}
      {navigation.outcome && !navBlocked && (
        <p role="status" className="drive-target-status">
          {messages[navigation.outcome]}
        </p>
      )}
      {!navBlocked && taskNotice !== 'dryingAsk' && (
        <p className="drive-status" data-state={state} role={state === 'uncertain' ? 'alert' : 'status'}>
          <i aria-hidden="true" />
          {state === 'blocked' && armReason ? t(armReason) : messages[state]}
        </p>
      )}
      <RecoveryButton drive={drive} />
      <RecoveryStatus drive={drive} />
    </div>
  );
}

export function DrivePad({ drive }: { drive: Drive }) {
  const {
    pad,
    messages,
    stop,
    stopAll,
    start,
    pressed,
    reverseAvailable,
    steeringBlocked,
    online,
    available,
    navBlocked,
    canTakeOver,
    motionBusy,
    leaving,
    state,
    held,
    letGo,
    canStopNavigation,
    navigation,
  } = drive;
  return (
    <div
      ref={pad}
      className="manual-drive-pad"
      dir="ltr"
      tabIndex={0}
      role="group"
      aria-label={messages.title}
      onBlur={event => {
        // A robot at rest goes on cleaning; one that moves needs the arrows under the finger.
        if (held() && !event.currentTarget.contains(event.relatedTarget)) stop();
      }}
      onKeyDown={event => {
        const direction = driveKeys.get(event.key);
        if (event.key === ' ') {
          event.preventDefault();
          stopAll();
          return;
        }
        if (!direction) return;
        event.preventDefault();
        if (!event.repeat) void start(direction, event.key);
      }}
    >
      {directions.map(([direction, Icon]) => (
        <button
          key={direction}
          type="button"
          className="drive-direction"
          data-direction={direction}
          data-held={pressed.includes(direction) || undefined}
          aria-label={messages[direction]}
          title={direction === 'reverse' && !reverseAvailable ? messages.reverseUnavailable : messages[direction]}
          disabled={
            steeringBlocked ||
            !online ||
            !available ||
            navigation.picking ||
            (navBlocked && !canTakeOver) ||
            (motionBusy && !(leaving && direction === 'forward')) ||
            state === 'uncertain' ||
            (direction === 'reverse' && !reverseAvailable)
          }
          onPointerDown={event => {
            // Also a second finger: one arrow drives while the other bends the way.
            if (event.button !== 0) return;
            event.preventDefault();
            pad.current?.focus({ preventScroll: true });
            event.currentTarget.setPointerCapture(event.pointerId);
            void start(direction, `pointer:${event.pointerId}`);
          }}
          onPointerUp={event => letGo(`pointer:${event.pointerId}`)}
          onPointerCancel={event => letGo(`pointer:${event.pointerId}`)}
          onLostPointerCapture={event => letGo(`pointer:${event.pointerId}`)}
          onContextMenu={event => event.preventDefault()}
        >
          <Icon size={21} aria-hidden="true" />
        </button>
      ))}
      <button
        type="button"
        className="manual-drive-stop"
        onPointerDown={stop}
        onClick={stopAll}
        disabled={navBlocked && (!canStopNavigation || navigation.state === 'navigationStopping')}
      >
        <Square size={19} fill="currentColor" aria-hidden="true" />
        <span>{messages.stop}</span>
      </button>
    </div>
  );
}

export function RecoveryButton({ drive }: { drive: Drive }) {
  const { state, navigation, online, recovery, setConfirmation, messages } = drive;
  return (
    (state === 'uncertain' || navigation.state === 'navigationUnknown') && (
      <button
        type="button"
        className="secondary-button"
        disabled={!online || recovery === 'checking'}
        onClick={() => setConfirmation(false)}
      >
        {messages.recover}
      </button>
    )
  );
}

export function RecoveryStatus({ drive: { recovery, messages } }: { drive: Drive }) {
  return recovery && <p role="status">{messages[recovery]}</p>;
}
