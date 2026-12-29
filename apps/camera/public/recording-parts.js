// What the parts of the recording player share: its video, its state, and what each part offers the others.

/**
 * @typedef {{
 *   onSeek: (at: number, options?: {sameMoment?: boolean}) => void,
 *   onPosition: (at: number) => void, onStopped: () => void, onFrame: () => void,
 *   onEnded: (boundary: import('./archive-coverage.js').Boundary) => boolean,
 *   onReady: (() => void) | undefined, onFailure: (message: string | null) => void,
 *   onReadStalled: (at: number, options: {timedOut: boolean}) => boolean, onTogglePlayback: (() => void) | undefined,
 *   onChooseSpeed: (() => void) | undefined
 * }} PlayerCallbacks
 *
 * @typedef {(patch: Partial<import('./recording-state.js').PlayerView>) => void} ShowPlayer
 * @typedef {{text: string}} PlayerStatus The line under the picture.
 *
 * @typedef {{
 *   state: import('./recording-state.js').PlayerState, video: HTMLVideoElement, show: ShowPlayer, status: PlayerStatus,
 *   firstFrameDeadlineMs: number, lifetime: AbortController,
 *   capture: import('./recording-capture.js').Capture,
 *   recovery: ReturnType<typeof import('./recording-recovery.js').playbackRecovery>
 * }} PlayerElements
 *
 * @typedef {{
 *   syncSound: () => void, setSpeed: (rate: number) => void, chosenRate: () => number, setPlaybackRate: () => void, keepReserve: () => void,
 *   chooseSpeed: (rate: number) => boolean, renderIntent: () => void, pauseVideo: () => void, playVideo: () => void,
 *   playbackDiagnostic: (reason: string, detail?: object) => void
 * }} PlaybackPart
 *
 * @typedef {{
 *   holdFrame: () => void, releaseHeldFrame: () => void, showFrame: () => void,
 *   waitForFirstFrame: (controller: AbortController, at: number, extending?: boolean) => void,
 *   recoverRead: (controller: AbortController | undefined, at: number, reason: string) => void
 * }} PicturePart
 *
 * @typedef {{
 *   currentOffset: () => number, stoppedAt: () => number | undefined, update: () => void, applySeek: () => void,
 *   rejectUncoveredSeek: () => void, seekBuffered: (instant: number) => boolean, catchUp: (at: number) => void
 * }} SeekPart
 *
 * @typedef {PlayerElements & PlayerCallbacks & PlaybackPart & PicturePart & SeekPart &
 *   {prepareSeek: (sameMoment?: boolean) => void}} Player
 *
 * What the buttons beside the picture do.
 * @typedef {{
 *   togglePlayback: () => void, recover: () => void, toggleSound: () => void, setVolume: (level: number) => void,
 *   chooseSpeed: (rate: number) => void, record: () => void, download: () => void
 * }} PlayerControls
 */

export {};
