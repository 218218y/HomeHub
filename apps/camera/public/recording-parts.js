// What the parts of the recording player share: its elements, its state, and what each part offers the others.

/**
 * @typedef {{
 *   onSeek: (at: number, options?: {sameMoment?: boolean}) => void,
 *   onPosition: (at: number) => void, onStopped: () => void, onFrame: () => void,
 *   onEnded: (boundary: import('./archive-coverage.js').Boundary) => boolean,
 *   onReady: (() => void) | undefined, onFailure: (message: string | null) => void,
 *   onReadStalled: (at: number, options: {timedOut: boolean}) => boolean, onTogglePlayback: (() => void) | undefined,
 * }} PlayerCallbacks
 *
 * @typedef {{
 *   state: import('./recording-state.js').PlayerState, video: HTMLVideoElement, status: HTMLElement, prompt: HTMLElement,
 *   placeholder: HTMLElement, controls: HTMLElement, playPause: HTMLButtonElement, recoveryButton: HTMLButtonElement,
 *   sound: HTMLButtonElement, volume: HTMLInputElement, iconAsset: string, firstFrameDeadlineMs: number,
 *   lifetime: AbortController,
 *   listen: <T extends keyof HTMLElementEventMap>(
 *     target: HTMLElement, name: T, listener: (event: HTMLElementEventMap[T]) => void) => void,
 *   speed: ReturnType<typeof import('./recording-speed.js').playbackSpeed>,
 *   capture: import('./recording-capture.js').Capture,
 *   recovery: ReturnType<typeof import('./recording-recovery.js').playbackRecovery>
 * }} PlayerElements
 *
 * @typedef {{
 *   syncSound: () => void, setPlaybackRate: () => void, keepReserve: () => void, changeSpeed: () => void,
 *   renderIntent: () => void, pauseVideo: () => void, playVideo: () => void,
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
 */

export {};
