import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Gamepad2, Video } from 'lucide-react';
import { Modal } from './Modal';
import type { DriveTarget } from './MapView';
import {
  type CameraView,
  TargetTools,
  DockActions,
  RecoveryDialog,
  DriveMessages,
  DrivePad,
  RecoveryButton,
  RecoveryStatus,
} from './ManualDriveParts';
import { useManualDrive } from './useManualDrive';

type DriveMap = (options: { headerAction: ReactNode; targetSelection: DriveTarget }) => ReactNode;
type DriveCamera = {
  /** What this robot can show. */
  views: readonly CameraView[];
  /** The person may look now, also while the robot works and cannot be driven. */
  available: boolean;
  show: (options: {
    view: CameraView;
    moving: boolean;
    /** The code of the camera, for as long as the window is open. */
    code: RefObject<string | undefined>;
    backToDriving: () => void;
  }) => ReactNode;
};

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
  const [view, setView] = useState<CameraView>();
  const code = useRef<string>(undefined);
  // The next window begins with the map, and the robot asks for its code again.
  useEffect(() => {
    if (open) return;
    setView(undefined);
    code.current = undefined;
  }, [open]);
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
            {camera?.views.includes('video') && (
              <button
                type="button"
                className="drive-launcher"
                disabled={!camera.available}
                onClick={() => {
                  setView('video');
                  setOpen(true);
                }}
              >
                <Video size={20} aria-hidden="true" />
                <span>{t('robotVideo')}</span>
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
          className={view === 'video' ? 'drive-modal drive-video' : 'drive-modal'}
          initialFocusRef={pad}
        >
          <div className="drive-stage" data-view={view}>
            <div className="drive-map">
              {map({
                headerAction: <TargetTools drive={drive} camera={camera && { views: camera.views, view, setView }} />,
                targetSelection: navigation.selection,
              })}
            </div>
            {view &&
              camera?.show({
                view,
                moving: drive.moving,
                code,
                backToDriving: () => pad.current?.focus({ preventScroll: true }),
              })}
          </div>
          <div className="drive-console">
            <DriveMessages drive={drive} video={view === 'video'} />
            <DrivePad drive={drive} />
          </div>
        </Modal>
      )}
    </>
  );
}
