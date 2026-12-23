import { useEffect, useRef } from 'react';
import { Icon } from '../../shared/ui/react/Icon.tsx';
import { bindLiveTalk, supportsLiveTalk, createTalkCoordinator } from '../../apps/camera/public/live-talk.js';
import { bindMediaRecording } from '../../apps/camera/public/live-recording.js';
import type { createMsePlayer } from '../../apps/camera/public/mse-player.js';

type Player = ReturnType<typeof createMsePlayer>;
type Source = { player: Player; owner: string; direct: boolean };
type Controls = {
  close: (player: Player) => void;
  stopTalk: () => Promise<boolean>;
  stopRecording: () => Promise<void>;
  refresh: () => void;
};
type Props = {
  camera: string;
  local: string;
  mount: string;
  gateway: boolean;
  tab: string;
  talk: boolean;
  talkPCMA?: true;
  recording: boolean;
  allowed: boolean;
  blocked: boolean;
  source?: Source;
  reconnect: () => void;
  setSound: (sound: boolean) => void;
  controls: { current: Controls | undefined };
};

const speakers = createTalkCoordinator();
function relay(path: string, envelope: (address: string, payload: object) => object): typeof fetch {
  return (address, init) => {
    if (typeof address !== 'string' || typeof init?.body !== 'string')
      return Promise.reject(new Error('Invalid Camera relay request'));
    const headers = new Headers(init.headers);
    headers.set('X-HomeHub-Client', 'shortcut');
    return fetch(path, {
      ...init,
      headers,
      redirect: 'error',
      body: JSON.stringify(envelope(address, JSON.parse(init.body))),
    });
  };
}

export type CameraShortcutMediaControls = Controls;

export function CameraShortcutMedia(props: Props) {
  const { camera, local, mount, gateway, tab, controls } = props;
  const latest = useRef(props);
  latest.current = props;
  const lastPlayer = useRef<Player | undefined>(undefined);
  if (props.source) lastPlayer.current = props.source.player;
  const talkButton = useRef<HTMLButtonElement>(null);
  const talkStatus = useRef<HTMLParagraphElement>(null);
  const recordButton = useRef<HTMLButtonElement>(null);
  const recordPanel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!talkButton.current || !talkStatus.current || !recordButton.current || !recordPanel.current) return;
    const lifetime = new AbortController();
    let returnAudio: { player: Player; muted: boolean } | undefined;
    const activeSource = () => (latest.current.allowed ? latest.current.source : undefined);
    const speaker = bindLiveTalk(
      {
        id: camera,
        buttons: { talk: talkButton.current },
        get owner() {
          return activeSource()?.owner;
        },
        get player() {
          return activeSource()?.player;
        },
        get features() {
          return { talkPCMA: latest.current.talkPCMA };
        },
      },
      talkStatus.current,
      (listening: boolean) => {
        if (listening) {
          const player = activeSource()?.player;
          if (!player) return;
          returnAudio = { player, muted: player.video.muted };
          player.video.muted = false;
          latest.current.setSound(true);
        } else if (returnAudio) {
          const { player, muted } = returnAudio;
          returnAudio = undefined;
          player.video.muted = muted;
          if (activeSource()?.player === player) latest.current.setSound(!muted);
        }
      },
      () => latest.current.reconnect(),
      () => latest.current.talk && !latest.current.blocked && activeSource()?.direct === true,
      speakers,
      {},
      gateway ? mount : '',
      {
        signal: lifetime.signal,
        request: gateway ? fetch : relay(local + '/talk', (_address, payload) => ({ ...payload, id: camera })),
      },
    );
    const recorder = bindMediaRecording(recordButton.current, recordPanel.current, tab, {
      mount: gateway ? mount : '',
      label: 'הקלט שידור חי',
      signal: lifetime.signal,
      retryStart: false,
      source() {
        const source = activeSource();
        const recording = source?.player.recordingSource;
        if (!source || !recording || !latest.current.recording || latest.current.blocked) return;
        return { ...recording, camera, view: source.owner };
      },
      unavailable: () =>
        latest.current.recording
          ? activeSource()
            ? 'ממתין למקור הקלטה מהשידור'
            : 'הפעילו את השידור כדי להקליט'
          : undefined,
      request: gateway
        ? fetch
        : relay(local + '/recording', (address, payload) => ({
            ...payload,
            camera,
            action: address.slice(address.lastIndexOf('/') + 1),
          })),
      downloadPath: (ticket: string) =>
        gateway ? mount + '/api/live-recordings/download/' + ticket : local + '/recording/download/' + ticket,
    });
    const binding = {
      close(player: Player) {
        speaker.stop();
        speaker.playerClosed(player);
        void recorder.stop();
      },
      stopTalk: speaker.stopAndConfirm,
      stopRecording: recorder.stop,
      refresh: recorder.render,
    };
    controls.current = binding;
    recorder.render();
    return () => {
      speaker.stop();
      speaker.playerClosed(lastPlayer.current);
      recorder.suspend();
      lifetime.abort();
      if (controls.current === binding) controls.current = undefined;
    };
  }, [camera, controls, gateway, local, mount, tab]);

  const { allowed, source, talk, recording, blocked } = props;
  useEffect(() => {
    if (!allowed || !source || !talk) void controls.current?.stopTalk();
    if (!allowed || !source || !recording) void controls.current?.stopRecording();
    controls.current?.refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Only a new player matters, not a new description of the same one.
  }, [allowed, controls, source?.player, recording, talk, blocked]);

  return (
    <>
      <button
        ref={talkButton}
        type="button"
        className="tile-button action-talk"
        hidden={!talk || !supportsLiveTalk({ talkPCMA: props.talkPCMA })}
        disabled={!allowed || !source?.direct}
        title="פתח דיבור דו־צדדי"
        aria-label="פתח דיבור דו־צדדי"
      >
        <Icon name="microphone" />
      </button>
      <button ref={recordButton} type="button" className="tile-button action-record" hidden aria-label="הקלט שידור חי">
        <span className="record-glyph" aria-hidden="true" />
      </button>
      <p ref={talkStatus} hidden className="talk-status" role="status" />
      <div ref={recordPanel} hidden className="live-recording">
        <span className="live-recording-status" role="status" /> <output className="live-recording-time" dir="ltr" />
        <button type="button" hidden>
          הורד הקלטה
        </button>
      </div>
    </>
  );
}
