// What one recording player knows about its picture. Its parts read and change this object only,
// so that a stop or a new choice is seen by all of them at once.
import { savedCameraAudio } from './layout-preference.js';
import { noRecording } from './live-recording.js';

/**
 * @typedef {{start: number, duration: number, event?: boolean}} Clip
 * @typedef {Clip & {progressive?: boolean | undefined}} Batch
 * @typedef {{from: number, to: number, cursor: number, interrupted: boolean}} SourceGap
 * @typedef {{
 *   from: number, to: number, contiguous?: boolean, phase?: 'seeking' | 'playing' | undefined,
 *   replay?: boolean | undefined, action?: string | undefined, interrupted?: boolean, started?: number,
 *   timer?: ReturnType<typeof setTimeout>
 * }} DecoderRecovery The decoder stopped at `from`, and `to` is the next place it can play.
 *
 * @typedef {object} PlayerState
 * @property {AbortController | undefined} request The read that owns the picture now.
 * @property {Clip | undefined} clip
 * @property {string | undefined} objectUrl
 * @property {number | undefined} pendingSeek An offset in the clip that was asked for and is not shown yet.
 * @property {import('./archive-coverage.js').Boundary | undefined} completed
 * @property {number | undefined} retryAt
 * @property {number | undefined} lastPresented The camera's time of the last frame on the screen.
 * @property {(() => void) | undefined} restartFrameWatch
 * @property {boolean} rejectedSeek
 * @property {number} startOffset
 * @property {number} mediaSpeed Camera seconds in one second of the received media.
 * @property {number} requestedSpeed
 * @property {number} speed The speed of the viewing now.
 * @property {number} continuousRate The speed chosen for continuous viewing.
 * @property {number} clipRate The speed chosen for single clips.
 * @property {boolean} continuous
 * @property {boolean} streamFinished
 * @property {boolean} sessionSpent Frames of an earlier scan, or of another rate, can still arrive in this session.
 * @property {boolean} interrupted The read failed, and what was received is still playing.
 * @property {HTMLCanvasElement | undefined} heldFrame The last picture, while a new read opens at the same moment.
 * @property {boolean} clientRate
 * @property {boolean} scanRefilling
 * @property {boolean} soundOn
 * @property {boolean} autoplayMuted
 * @property {boolean} wantsPlay What the viewer asked for, also while nothing can play.
 * @property {boolean} readyToPlay
 * @property {boolean} startNearby
 * @property {boolean} buildingReserve
 * @property {boolean} reportedReady
 * @property {boolean} held A player beside this one is not ready yet.
 * @property {boolean} sharedRate
 * @property {boolean} absoluteMediaClock
 * @property {boolean | undefined} sharedPlaying
 * @property {ReturnType<typeof setTimeout> | undefined} waitingTimer
 * @property {SourceGap | undefined} sourceGap
 * @property {DecoderRecovery | undefined} decoderRecovery
 * @property {number | undefined} lastAutomaticRecovery
 * @property {ReturnType<typeof setTimeout> | undefined} firstFrameTimer
 * @property {number} firstFrameTarget
 * @property {number} firstFrameProgress
 * @property {number} firstFrameHardDeadline
 * @property {import('./live-recording.js').Source | undefined} captureSource
 * @property {number | undefined} captureEnd
 * @property {string | undefined} captureHint
 * @property {number} playAttempt
 */

/**
 * What the page shows of the player: its buttons, the line under the picture, and the text in place of a picture.
 * The video itself stays with the player.
 * @typedef {{
 *   controls: boolean, playing: boolean, shared: boolean, recovery: string | undefined, message: string,
 *   placeholder: boolean, prompt: string | undefined, muted: boolean, silence: 'fast' | 'blocked' | undefined,
 *   volume: number, speed: number, fast: boolean, recording: import('./live-recording.js').RecordingView
 * }} PlayerView
 * `shared` means that the play button belongs to several cameras on one clock. `recovery` is what the button that
 * continues after a stop does. Without a `prompt`, the page says what can be chosen. `silence` is why there is no sound
 * although it was asked for, and `fast` allows the speeds that only a continuous recording has.
 */
/** Before anything was chosen. @type {PlayerView} */
export const idlePlayer = {
  controls: false,
  playing: false,
  shared: false,
  recovery: undefined,
  message: '',
  placeholder: true,
  prompt: undefined,
  muted: true,
  silence: undefined,
  volume: 1,
  speed: 1,
  fast: true,
  recording: noRecording,
};

export const gapMessage = 'הניגון נעצר בין טווחים שנטענו. אפשר להמשיך מהתמונה הזמינה הבאה.';
export const waitingMessage = 'ממתין להמשך ההקלטה…';
export const recoveringMessage = 'מחדש ניגון מהתמונה האחרונה…';

/** @returns {PlayerState} */
export function playerState() {
  return {
    request: undefined,
    clip: undefined,
    objectUrl: undefined,
    pendingSeek: undefined,
    completed: undefined,
    retryAt: undefined,
    lastPresented: undefined,
    restartFrameWatch: undefined,
    rejectedSeek: false,
    startOffset: 0,
    mediaSpeed: 1,
    requestedSpeed: 1,
    speed: 1,
    continuousRate: 1,
    clipRate: 1,
    continuous: true,
    streamFinished: false,
    sessionSpent: false,
    interrupted: false,
    heldFrame: undefined,
    clientRate: false,
    scanRefilling: false,
    soundOn: savedCameraAudio(),
    autoplayMuted: false,
    wantsPlay: true,
    readyToPlay: false,
    startNearby: false,
    buildingReserve: false,
    reportedReady: false,
    held: false,
    sharedRate: false,
    absoluteMediaClock: false,
    sharedPlaying: undefined,
    waitingTimer: undefined,
    sourceGap: undefined,
    decoderRecovery: undefined,
    lastAutomaticRecovery: undefined,
    firstFrameTimer: undefined,
    firstFrameTarget: 0,
    firstFrameProgress: 0,
    firstFrameHardDeadline: 0,
    captureSource: undefined,
    captureEnd: undefined,
    captureHint: undefined,
    playAttempt: 0,
  };
}
