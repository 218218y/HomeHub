// Reading from the camera: one read at a time, opened at a chosen moment, continued, and opened again after a fault.
import { personPlaybackStart, dayBounds, localParts, coveringClip } from './archive-timeline.js';
import { mount } from './runtime.js';
import { passingFailure } from './camera-http.js';
import { sameClip, validTime } from './archive-parts.js';

/**
 * @typedef {import('./archive-contracts.js').Catalog} Catalog
 * @typedef {import('./archive-contracts.js').Clip} Clip
 */

/** @param {number} ms @param {AbortSignal} signal @returns {Promise<void>} */
function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    signal.addEventListener('abort', cancel, { once: true });
  });
}

// Clip times are whole seconds, so consecutive files can be listed a second apart.
const listedGapSeconds = 1;

// Continuous viewing passes over a hole in the recordings up to this long by itself.
const skippedGapSeconds = 30;

const recoveryProgress = 2;

// A read that failed is opened again from the last picture. Viewing beyond that
// point starts the count again; a fault that stays in one place is reported.
export const recoveryDelays = [0, 1000, 3000];

/** @template {import('./archive-controller.js').Target} T @param {import('./archive-parts.js').Archive<T>} archive */
export function archiveReading(archive) {
  const {
    onNavigate,
    state,
    sharedInstant,
    requests,
    lifetime,
    blocked,
    onRequest,
    status,
    beforeRead,
    emptyMessage,
    onUnavailable,
    gap,
    onReadOutcome,
  } = archive;

  /** @param {number} at @param {{resume?: boolean, person?: number | undefined}} [options] */
  function navigateTo(at, { resume = false, person } = {}) {
    archive.rail.anchorPerson(person);
    return onNavigate?.(at, { person }) === true ? undefined : seek(at, { resume, person });
  }

  /** @param {number} at */
  function navigateToPerson(at) {
    const start = personPlaybackStart(state.data?.clips ?? [], at);
    if (start !== undefined)
      return navigateTo(Math.max(dayBounds(localParts(at).date)[0], start), { resume: true, person: at });
  }

  // Cameras shown together share one clock, so a hole in one of them is waited out.
  /** @param {number} at @param {AbortSignal} signal */
  async function sharedClockReaches(at, signal) {
    for (let now = sharedInstant(); now !== undefined && now < at; now = sharedInstant())
      await pause(Math.min(500, Math.max(20, (at - now) * 1000)), signal);
  }

  /**
   * The list on the screen already answers for a moment that is playing. Asking
   * the server again would only lengthen the pause between two reads.
   * @param {T} target @param {number} at @param {AbortSignal} signal
   * @param {{known: boolean, refresh: boolean, replace: boolean}} options
   */
  async function findRecording(target, at, signal, { known, refresh, replace }) {
    const match = known && state.data?.date === localParts(at).date ? coveringClip(state.data.clips, at) : undefined;
    if (state.data && match) {
      const owner = await requests.hold(target, replace);
      signal.throwIfAborted();
      return { result: { ...state.data, match, next: null }, owner, fromScreen: true };
    }
    const params = new URLSearchParams({ at: String(Math.floor(at)) });
    if (refresh) params.set('refresh', '1');
    return { ...(await requests.lookup(target, params, signal, replace)), fromScreen: false };
  }

  /** Says that the chosen time has no recording, and offers the next one.
   * @param {Catalog} result @param {number} at @param {boolean} continuing */
  function showGap(result, at, continuing) {
    archive.player.reset();
    archive.selectClip(undefined);
    archive.offer(result.next?.start, at);
    status.dataset.important = '';
    if (result.catalogStatus === 'partial' || result.catalogStatus === 'stale') {
      status.textContent = 'אין כיסוי מאומת בשעה שנבחרה.';
    } else if (continuing) {
      status.textContent = state.nextAt === undefined ? 'הגעתם לסוף ההקלטות הזמינות.' : 'יש פער עד ההקלטה הבאה.';
    } else status.textContent = emptyMessage;
    onUnavailable();
    finishPlayback('gap');
  }

  /**
   * @param {T} target @param {Clip} match @param {number} at
   * @param {{lease: AbortController, owner: string | undefined, bounded: boolean, nearestFrame: boolean}} options
   */
  function openStream(target, match, at, { lease, owner, bounded, nearestFrame }) {
    const params = new URLSearchParams();
    if (!bounded) params.set('continuous', '1');
    if (owner) params.set('view', owner);
    const reopen =
      target.features?.direct &&
      (async () => {
        lease.signal.throwIfAborted();
        const value = await requests.ownerFor(target, true);
        lease.signal.throwIfAborted();
        return value;
      });
    void archive.player.play(
      match,
      requests.pathFor(target) + '/' + match.start + '?' + params,
      at - match.start,
      reopen,
      !mount && target.features?.archiveRecording ? target.id : undefined,
      { nearestFrame },
    );
  }

  /** @param {Error} error @param {number} at @param {boolean} sameMoment @param {number | undefined} person */
  function readFailed(error, at, sameMoment, person) {
    const { name, message } = error;
    if (sameMoment && passingFailure(error) && recoverRead(at)) return;
    if (sameMoment) archive.player.offerRetry(at);
    if (person !== undefined && state.data?.date !== localParts(person).date) archive.rail.anchorPerson(undefined);
    status.dataset.important = '';
    status.textContent = name === 'TimeoutError' ? 'תם הזמן שהוקצב לחיבור להקלטות. נסו שוב.' : message;
    onUnavailable();
    finishPlayback('error');
  }

  /** @param {number} value @param {import('./archive-controller.js').SeekOptions} [options] */
  async function seek(
    value,
    {
      clip,
      continuing = false,
      force = false,
      refresh = false,
      restoring = false,
      resume = false,
      person,
      preservePrecision = false,
      retryingRead = false,
      sameMoment = continuing,
      delay = 0,
      skipped,
    } = {},
  ) {
    const precise = Math.round(value * 1000) / 1000;
    let at = clip
      ? Math.min(precise, clip.start + clip.duration - 0.15)
      : restoring || preservePrecision
        ? precise
        : Math.floor(value);
    if (lifetime.signal.aborted || !state.camera || blocked() || !validTime(at)) return;
    if (!retryingRead && !continuing) {
      state.recoveries = 0;
      state.recoveredAt = -Infinity;
    }
    archive.rail.setLiveReference(undefined);
    if (!continuing && !restoring) archive.rail.anchorPerson(person);
    const { signal } = continuing || restoring ? begin() : navigate();
    const exportRevision = state.selectionRevision;
    const target = state.camera;
    const previousMode = state.mode;
    const previousClip = state.boundedClip;
    state.mode = clip ? 'clip' : 'continuous';
    state.boundedClip = clip;
    state.requestedAt = at;
    if (resume) archive.player.intent = true;
    if (!continuing && !restoring) onRequest(at);
    archive.rail.position(at);
    if (
      !force &&
      !refresh &&
      previousMode === state.mode &&
      (!clip || sameClip(clip, previousClip)) &&
      archive.player.seekBuffered(at)
    ) {
      archive.selectClip(clip ?? coveringClip(state.data?.clips ?? [], at), at, Boolean(clip));
      return;
    }
    if (!restoring && !continuing) archive.selectClip(undefined);
    state.mediaLease?.abort();
    const lease = (state.mediaLease = new AbortController());
    state.presentedAt = undefined;
    archive.player.prepareSeek(sameMoment);
    state.skipNotice = skipped;
    if (skipped) archive.presentation.announce(skipped);
    status.textContent = retryingRead
      ? 'מחדש חיבור לאותה נקודת זמן…'
      : sameMoment
        ? (skipped ?? '')
        : 'בודק הקלטות בשעה שנבחרה…';
    try {
      if (delay) await pause(delay, signal);
      if (skipped) await sharedClockReaches(at, signal);
      await beforeRead?.(signal, sameMoment ? 'continue' : undefined);
      signal.throwIfAborted();
      const { result, owner, fromScreen } = await findRecording(target, at, signal, {
        known: sameMoment && !clip,
        refresh,
        replace: retryingRead || archive.player.sessionSpent,
      });
      signal.throwIfAborted();
      // Do not substitute another overlapping entry for a specifically selected clip.
      let match = clip ? result.clips.find(item => sameClip(item, clip)) : result.match;
      if (!match && continuing) {
        match = result.clips.find(item => item.start > at && item.start - at <= listedGapSeconds);
        if (match) at = match.start;
      }
      if (!fromScreen) archive.showCatalog({ ...result, match: match ?? null }, at);
      const following = result.next?.start;
      // Only a complete list proves that nothing was recorded in between.
      if (
        !match &&
        continuing &&
        result.catalogStatus === 'complete' &&
        following !== undefined &&
        following > at &&
        following - at <= skippedGapSeconds
      ) {
        const text = `אין הקלטה במשך ${following - at} שניות. ממשיכים מ־${localParts(following).time}.`;
        void seek(following, { continuing: true, force: true, skipped: text });
        return;
      }
      if (!match || at < match.start || at >= match.start + match.duration) {
        showGap(result, at, continuing);
        return;
      }
      archive.selectClip(match, at, Boolean(clip) && !restoring && state.selectionRevision === exportRevision);
      status.textContent = state.skipNotice ?? '';
      openStream(target, match, at, {
        lease,
        owner,
        bounded: Boolean(clip),
        nearestFrame: !clip && !continuing && (sameMoment || (!restoring && !preservePrecision)),
      });
    } catch (error) {
      if (!signal.aborted) readFailed(/** @type {Error} */ (error), at, sameMoment, person);
    }
  }

  /**
   * Opens the camera's reader again at the last picture that was shown.
   * @param {number} at @param {number} [cost] How much of the allowance this attempt uses.
   */
  function recoverRead(at, cost = 1) {
    if (!validTime(at) || !state.camera || blocked() || lifetime.signal.aborted) return false;
    if (at > state.recoveredAt + recoveryProgress) state.recoveries = 0;
    const delay = recoveryDelays[state.recoveries];
    if (delay === undefined) return false;
    state.recoveries += cost;
    state.recoveredAt = Math.max(state.recoveredAt, at);
    releaseReader();
    void seek(at, {
      clip: state.boundedClip,
      force: true,
      restoring: true,
      retryingRead: true,
      sameMoment: true,
      delay,
    });
    return true;
  }

  function begin() {
    archive.clearSkipNotice();
    state.operation?.abort();
    state.catalogRequest?.abort();
    state.rollover?.abort();
    state.rollover = undefined;
    gap.hidden = true;
    state.nextAt = undefined;
    archive.setNotice('');
    return (state.operation = new AbortController());
  }

  function navigate() {
    archive.events.cancelSearch();
    state.playbackRevision++;
    state.selectionRevision++;
    state.lastBoundary = undefined;
    archive.exportStrip?.navigate();
    return begin();
  }

  function releaseReader() {
    archive.clearSkipNotice();
    state.operation?.abort();
    state.mediaLease?.abort();
    state.mediaLease = undefined;
    state.rollover?.abort();
    state.rollover = undefined;
    archive.player.releaseRead();
    requests.release();
  }

  /** @param {'gap' | 'ended' | 'error'} outcome */
  function finishPlayback(outcome) {
    releaseReader();
    onReadOutcome?.(outcome);
  }

  function release() {
    releaseReader();
    archive.player.reset();
  }

  function stop({ keepCatalog = false } = {}) {
    navigate().abort();
    release();
    archive.exportStrip?.reset();
    state.requestedAt = state.presentedAt = state.lastBoundary = state.boundedClip = undefined;
    state.mode = 'continuous';
    if (!keepCatalog) {
      archive.rail.hide();
      archive.neighbours.clear();
      archive.events.clear();
      state.data = state.lastCacheNotice = undefined;
    }
  }

  /** @param {number} at */
  function suspendForNative(at) {
    const target = state.camera;
    const resumeAt = archive.player.presentedInstant ?? at;
    const clip = state.boundedClip;
    const intent = archive.player.intent;
    stop({ keepCatalog: true });
    const revision = state.playbackRevision;
    return (recoveryAt = resumeAt) => {
      if (state.camera !== target || state.playbackRevision !== revision) return;
      archive.player.intent = intent;
      void seek(recoveryAt, {
        clip: clip && recoveryAt >= clip.start && recoveryAt < clip.start + clip.duration ? clip : undefined,
        force: true,
        restoring: true,
      });
    };
  }

  return {
    navigateTo,
    navigateToPerson,
    seek,
    recoverRead,
    navigate,
    releaseReader,
    finishPlayback,
    release,
    stop,
    suspendForNative,
  };
}
