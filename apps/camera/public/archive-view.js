// What the page shows of a workspace of recordings. The modules of the archive keep the rest of what they know to
// themselves, and send the view only what changed.
import { noEvents } from './archive-events.js';
import { noClip } from './archive-export.js';
import { noNativePlayer } from './archive-native.js';
import { idlePlayer } from './recording-state.js';
import { mount } from './runtime.js';

/**
 * The panels that open from the timeline.
 * @typedef {'events' | 'information'} Menu
 *
 * What the buttons of the workspace do.
 * @typedef {{
 *   player: import('./recording-parts.js').PlayerControls,
 *   clip: import('./archive-export.js').ClipActions | undefined,
 *   menu: (menu: Menu | undefined) => void, timeline: () => void, fullscreen: () => void, later: () => void,
 *   event: (event: import('./archive-events.js').EventRow) => void
 * }} WorkspaceActions
 *
 * @typedef {{
 *   player: import('./recording-state.js').PlayerView, notice: {text: string, important: boolean}, later: boolean,
 *   preview: {text: string, notice: boolean} | undefined, rail: boolean, timelineOpen: boolean, full: boolean,
 *   floating: boolean, folded: boolean, menu: Menu | undefined,
 *   events: import('./archive-events.js').EventsView, clip: import('./archive-export.js').ClipView,
 *   native: import('./archive-native.js').NativeView, remote: boolean,
 *   actions?: WorkspaceActions | undefined, nativeActions?: import('./archive-native.js').NativeActions | undefined
 * }} WorkspaceView
 * `later` offers the recording after a gap. `preview` stands over the picture: the time that is pointed at, or a short
 * notice. `rail` means that there is a day to draw. While `floating`, the buttons of the player stand on the picture,
 * and nothing in a `folded` timeline can be reached. `remote` is a page that is watched away from home.
 */
/** Before a camera is chosen. @type {WorkspaceView} */
export const emptyWorkspace = {
  player: idlePlayer,
  notice: { text: '', important: false },
  later: false,
  preview: undefined,
  rail: false,
  timelineOpen: false,
  full: false,
  floating: false,
  folded: false,
  menu: undefined,
  events: noEvents,
  clip: noClip,
  native: noNativePlayer,
  remote: Boolean(mount),
};
