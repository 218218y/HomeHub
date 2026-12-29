import type { ReactNode } from 'react';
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
import { useManualDrive } from './useManualDrive';

export function ManualDrive({
  map,
  stationHost,
  ...options
}: Parameters<typeof useManualDrive>[0] & {
  stationHost: HTMLElement | null;
  map: (options: { headerAction: ReactNode; targetSelection: DriveTarget }) => ReactNode;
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
          <div className="drive-map">
            {map({ headerAction: <TargetTools drive={drive} />, targetSelection: navigation.selection })}
          </div>
          <div className="drive-console">
            <DriveMessages drive={drive} />
            <DrivePad drive={drive} />
          </div>
        </Modal>
      )}
    </>
  );
}
