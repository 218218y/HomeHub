import { useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Gamepad2 } from 'lucide-react';
import { Modal } from './Modal';
import type { DriveTarget } from './MapView';
import {
  TargetTools,
  DockActions,
  RecoveryDialog,
  DriveMessages,
  DrivePad,
  RecoveryButton,
  RecoveryStatus,
} from './ManualDriveParts';
import { useManualDrive, type Drive } from './useManualDrive';

type DriveMap = (options: { headerAction: ReactNode; targetSelection: DriveTarget }) => ReactNode;
type DriveCamera = (options: { moving: boolean; backToDriving: () => void }) => ReactNode;

export function ManualDrive({
  map,
  camera,
  stationHost,
  ...options
}: Parameters<typeof useManualDrive>[0] & {
  stationHost: HTMLElement | null;
  /** What the robot sees. Absent: this robot has no camera that HomeHub can use. */
  camera?: DriveCamera;
  map: DriveMap;
}) {
  const { host } = options;
  const drive = useManualDrive(options);
  const {
    open,
    available,
    navBlocked,
    launcher,
    online,
    setOpen,
    messages,
    state,
    dockNotice,
    leaveNotice,
    leaveReason,
    t,
    confirmation,
    close,
    pad,
    navigation,
  } = drive;
  return (
    <>
      {stationHost && !open && createPortal(<DockActions drive={drive} />, stationHost)}
      {host &&
        createPortal(
          <>
            {(available || navBlocked) && (
              <button
                type="button"
                ref={launcher}
                className="drive-launcher"
                disabled={!online}
                onClick={() => setOpen(true)}
              >
                <Gamepad2 size={20} aria-hidden="true" />
                <span>{messages.title}</span>
              </button>
            )}
            {!open && (state === 'uncertain' || navBlocked) && (
              <>
                <p role={navigation.state === 'navigationAccepted' ? 'status' : 'alert'}>
                  {navBlocked ? messages[navigation.state] : messages.uncertain}
                </p>
                <RecoveryButton drive={drive} />
              </>
            )}
            {!open && dockNotice && <p role="status">{messages[dockNotice]}</p>}
            {!open && leaveNotice && (
              <p
                role={
                  leaveNotice === 'leaveRefused' || leaveNotice === 'leaveUnknown' || leaveNotice === 'leaveStayed'
                    ? 'alert'
                    : 'status'
                }
              >
                {leaveNotice === 'leaveRefused' && leaveReason ? t(leaveReason) : messages[leaveNotice]}
              </p>
            )}
            {!open && <RecoveryStatus drive={drive} />}
          </>,
          host,
        )}
      {confirmation !== null && <RecoveryDialog drive={drive} />}
      {open && confirmation === null && (
        <Modal
          title={messages.title}
          closeLabel={messages.close}
          close={close}
          className="drive-modal"
          initialFocusRef={pad}
        >
          <DriveStage drive={drive} map={map} camera={camera} />
          <div className="drive-console">
            <DriveMessages drive={drive} />
            <DrivePad drive={drive} />
          </div>
        </Modal>
      )}
    </>
  );
}

/** The map, and beside it what the robot sees. The camera closes together with the window. */
function DriveStage({ drive, map, camera }: { drive: Drive; map: DriveMap; camera?: DriveCamera }) {
  const { navigation, moving, pad } = drive;
  const [shown, setShown] = useState(false);
  const toggle = camera && { shown, toggle: () => setShown(value => !value) };
  return (
    <div className="drive-stage" data-camera={!!camera && shown}>
      <div className="drive-map">
        {map({
          headerAction: <TargetTools drive={drive} camera={toggle} />,
          targetSelection: navigation.selection,
        })}
      </div>
      {shown && camera?.({ moving, backToDriving: () => pad.current?.focus({ preventScroll: true }) })}
    </div>
  );
}
