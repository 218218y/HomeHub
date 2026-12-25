// What the parts of the archive workspace share: its state, its view, and what each part offers the others.

/** @param {number | undefined} at @returns {at is number} */
export const validTime = at => at !== undefined && Number.isFinite(at) && at >= 1 && at <= 0xffffffff;
/** @param {Clip | undefined} left @param {Clip | undefined} right */
export const sameClip = (left, right) => left?.start === right?.start && left?.duration === right?.duration;

/**
 * @typedef {import('./archive-contracts.js').Catalog} Catalog
 * @typedef {import('./archive-contracts.js').Clip} Clip
 * @typedef {import('./archive-controller.js').Target} Target
 */

/**
 * @template {Target} T
 * @typedef {object} ArchiveState
 * @property {T | undefined} camera
 * @property {AbortController | undefined} operation The search for a recording that is running now.
 * @property {AbortController | undefined} catalogRequest
 * @property {AbortController | undefined} mediaLease
 * @property {(AbortController & {date: string, retryAt?: number}) | undefined} rollover The read of the next day's list.
 * @property {Catalog | undefined} data The list on the screen.
 * @property {number | undefined} requestedAt
 * @property {number | undefined} presentedAt
 * @property {string} mode `continuous`, or `clip` for one chosen clip.
 * @property {Clip | undefined} boundedClip
 * @property {number | undefined} nextAt The recording the viewer can continue to after a gap.
 * @property {number | undefined} lastBoundary
 * @property {string} notice What the line about the chosen time says.
 * @property {string | undefined} lastCacheNotice
 * @property {number} playbackRevision
 * @property {number} selectionRevision
 * @property {number} recoveries How much of the allowance for opening a failed read again is used.
 * @property {number} recoveredAt
 * @property {string | undefined} skipNotice
 * @property {ReturnType<typeof setTimeout> | undefined} skipNoticeTimer
 */

/** The state of a workspace before a camera is chosen. @returns {ArchiveState<Target>} */
export const archiveState = () => ({
  camera: undefined,
  operation: undefined,
  catalogRequest: undefined,
  mediaLease: undefined,
  rollover: undefined,
  data: undefined,
  requestedAt: undefined,
  presentedAt: undefined,
  mode: 'continuous',
  boundedClip: undefined,
  nextAt: undefined,
  lastBoundary: undefined,
  notice: '',
  lastCacheNotice: undefined,
  playbackRevision: 0,
  selectionRevision: 0,
  recoveries: 0,
  recoveredAt: -Infinity,
  skipNotice: undefined,
  skipNoticeTimer: undefined,
});

/**
 * @template {Target} T
 * @typedef {{
 *   state: ArchiveState<T>, view: import('./camera-shell.js').ArchiveWorkspace, lifetime: AbortController,
 *   requests: ReturnType<typeof import('./archive-requests.js').archiveRequests<T>>,
 *   externalFullscreen: boolean | undefined, emptyMessage: string, claim: ((group: string | undefined) => void) | undefined,
 *   beforeRead: ((signal: AbortSignal, purpose?: 'catalog' | 'continue') => unknown) | undefined,
 *   blocked: () => boolean, sharedInstant: () => number | undefined,
 *   onCatalog: (catalog: Catalog, at?: number) => void, onRequest: (at: number) => void, onUnavailable: () => void,
 *   onReadOutcome: ((outcome: 'catalog' | 'catalog-error' | 'gap' | 'ended' | 'error') => void) | undefined,
 *   onNavigate: ((at: number, options: {person?: number | undefined}) => boolean) | undefined,
 *   events: ReturnType<typeof import('./archive-events.js').archiveEvents<T>>,
 *   neighbours: ReturnType<typeof import('./archive-neighbours.js').neighbourDays>,
 *   presentation: ReturnType<typeof import('./archive-presentation.js').archivePresentation>,
 *   rail: ReturnType<typeof import('./archive-timeline.js').archiveTimeline>,
 *   player: ReturnType<typeof import('./recording-player.js').recordingPlayer>,
 *   exportStrip: ReturnType<typeof import('./archive-export.js').archiveExport> | null
 * }} ArchiveElements
 */

/**
 * @typedef {{
 *   showCatalog: (result: Catalog, at: number | undefined, preservePosition?: boolean) => void,
 *   updateRail: (at: number) => void,
 *   readCached: (options?: {date?: string | undefined, quiet?: boolean}) => Promise<Partial<Catalog> | undefined>,
 *   load: (options?: {date?: string | undefined, refresh?: boolean}) => Promise<Catalog | undefined>
 * }} CatalogPart
 *
 * @typedef {{
 *   navigateTo: (at: number, options?: {resume?: boolean, person?: number | undefined}) => Promise<void> | undefined,
 *   navigateToPerson: (at: number) => Promise<void> | undefined,
 *   seek: (value: number, options?: import('./archive-controller.js').SeekOptions) => Promise<void>,
 *   recoverRead: (at: number, cost?: number) => boolean, navigate: () => AbortController, releaseReader: () => void,
 *   finishPlayback: (outcome: 'gap' | 'ended' | 'error') => void, release: () => void,
 *   stop: (options?: {keepCatalog?: boolean}) => void, suspendForNative: (at: number) => (recoveryAt?: number) => void
 * }} ReadingPart
 *
 * @typedef {{
 *   offer: (at: number | undefined, after: number) => void, setNotice: (text: string | null, important?: boolean) => void,
 *   clearSkipNotice: () => void,
 *   selectClip: (clip: Clip | undefined, offset?: number, explicit?: boolean, userChoice?: boolean) => void
 * }} MessagesPart
 */

/** @template {Target} T @typedef {ArchiveElements<T> & CatalogPart & ReadingPart & MessagesPart} Archive */
