import { useEffect, useRef, useState } from 'react';
import { bindLiveTalk, createTalkCoordinator, noTalk, supportsLiveTalk } from '../../apps/camera/public/live-talk.js';
import { bindMediaRecording, noRecording, type RecordingView } from '../../apps/camera/public/live-recording.js';
import { RecordButton, RecordingStatus } from '../../apps/camera/web/recording-controls.tsx';
import { TalkButton, TalkStatus } from '../../apps/camera/web/talk-controls.tsx';
import { shortcutFetch } from './shortcut-request.mts';
import type { createMsePlayer } from '../../apps/camera/public/mse-player.js';

type Player = ReturnType<typeof createMsePlayer>;
type Source = { player: Player; owner: string; direct: boolean };
type Controls = {
  close: (player: Player) => void;
  talk: () => void;
  stopTalk: () => Promise<boolean>;
  record: () => Promise<void>;
  stopRecording: () => Promise<void>;
  download: () => void;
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
  /** The camera is read again: the buttons stay as they were, and a press waits for the answer. */
  kept: boolean;
  press: (kind: 'talk' | 'record') => void;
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
    return shortcutFetch(path, {
      ...init,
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
  const [talkView, showTalk] = useState(noTalk);
  const [recordingView, showRecording] = useState<RecordingView>(noRecording);

  useEffect(() => {
    let returnAudio: { player: Player; muted: boolean } | undefined;
    const activeSource = () => (latest.current.allowed ? latest.current.source : undefined);
    const speaker = bindLiveTalk(
      {
        id: camera,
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
      showTalk,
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
      { request: gateway ? fetch : relay(local + '/talk', (_address, payload) => ({ ...payload, id: camera })) },
    );
    const showRecorder = (next: RecordingView) =>
      showRecording(shown => (latest.current.kept && next.unavailable && !shown.active ? shown : next));
    const recorder = bindMediaRecording(showRecorder, tab, {
      mount: gateway ? mount : '',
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
      talk: speaker.press,
      stopTalk: speaker.stopAndConfirm,
      record: recorder.press,
      stopRecording: recorder.stop,
      download: recorder.download,
      refresh: recorder.render,
    };
    controls.current = binding;
    recorder.render();
    return () => {
      speaker.stop();
      speaker.playerClosed(lastPlayer.current);
      recorder.suspend();
      if (controls.current === binding) controls.current = undefined;
    };
  }, [camera, controls, gateway, local, mount, tab]);

  const { allowed, kept, press, source, talk, recording, blocked } = props;
  useEffect(() => {
    if (!allowed || !source || !talk) void controls.current?.stopTalk();
    if (!allowed || !source || !recording) void controls.current?.stopRecording();
    controls.current?.refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Only a new player matters, not a new description of the same one.
  }, [allowed, kept, controls, source?.player, recording, talk, blocked]);

  return (
    <>
      <TalkButton
        view={talkView}
        hidden={!talk || !supportsLiveTalk({ talkPCMA: props.talkPCMA })}
        disabled={!(allowed || kept) || !source?.direct}
        press={() => press('talk')}
      />
      <RecordButton view={recordingView} press={() => press('record')} />
      <TalkStatus view={talkView} />
      <RecordingStatus view={recordingView} download={() => controls.current?.download()} />
    </>
  );
}
