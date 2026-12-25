// What the workspace answers its player, the strip for saving a clip, and the days beside the shown one.
import { sameClip, validTime } from './archive-parts.js';
import { recoveryDelays } from './archive-reading.js';
import { coveredPersonTimes, coveringClip } from './archive-timeline.js';

const skipNoticeMs = 3000;

/**
 * @template {import('./archive-controller.js').Target} T
 * @param {import('./archive-parts.js').Archive<T>} archive @param {(at: number) => void} onPosition
 * @returns {Pick<import('./recording-parts.js').PlayerCallbacks, 'onReadStalled' | 'onFailure' | 'onStopped' | 'onPosition' | 'onEnded'>}
 */
export function playbackReports(archive, onPosition) {
  const { state, onUnavailable, onReadOutcome } = archive;
  return {
    // A read that timed out already waited for the camera, and is tried once more.
    onReadStalled: (at, { timedOut }) => archive.recoverRead(at, timedOut ? recoveryDelays.length : 1),
    onFailure(message) {
      onUnavailable();
      if (onReadOutcome) archive.setNotice(message, true);
      archive.finishPlayback('error');
    },
    onStopped() {
      onUnavailable();
      archive.finishPlayback('ended');
    },
    onPosition(at) {
      state.presentedAt = at;
      if (state.skipNotice !== undefined) state.skipNoticeTimer ??= setTimeout(archive.clearSkipNotice, skipNoticeMs);
      archive.updateRail(at);
      if (archive.exportStrip) {
        const current = state.boundedClip ?? coveringClip(state.data?.clips ?? [], at);
        if (current && !sameClip(current, archive.exportStrip.clip)) archive.selectClip(current, at);
        archive.exportStrip.position(at, state.boundedClip);
      }
      onPosition(at);
    },
    onEnded({ verifiedEnd, gapStart, nextCandidate, unverified, verifiedTail }) {
      if (state.mode !== 'continuous') return false;
      if (unverified && !verifiedTail) {
        const at = archive.player.presentedInstant ?? archive.player.instant;
        // Everything up to the end was on the screen, so only the next read is missing.
        const complete = at !== undefined && validTime(nextCandidate) && Math.abs(nextCandidate - at) <= 0.25;
        if (at !== undefined && archive.recoverRead(complete ? nextCandidate : at)) return true;
      }
      if (gapStart !== undefined || unverified) {
        archive.offer(nextCandidate, Math.max(state.requestedAt ?? 0, gapStart ?? 0));
        archive.setNotice(
          verifiedTail
            ? 'המצלמה סיפקה וידאו עד סוף הקטע, עם התחלה מאוחרת. אפשר להמשיך להקלטה הבאה.'
            : unverified
              ? 'כיסוי ההקלטה לא אומת. אפשר לנסות שוב או לבחור נקודת זמן אחרת.'
              : 'התקבל קטע חלקי. אפשר להמשיך להקלטה הבאה.',
          true,
        );
        return false;
      }
      if (
        !validTime(verifiedEnd) ||
        verifiedEnd <= (state.requestedAt ?? 0) ||
        verifiedEnd <= (state.lastBoundary ?? 0)
      )
        return false;
      state.lastBoundary = verifiedEnd;
      void archive.seek(verifiedEnd, { continuing: true, force: true });
      return true;
    },
  };
}

/**
 * What the strip for saving a clip asks of the workspace.
 * @template {import('./archive-controller.js').Target} T
 * @param {import('./archive-parts.js').Archive<T>} archive
 * @returns {Omit<Parameters<typeof import('./archive-export.js').archiveExport>[0], 'range' | 'show'>}
 */
export function exportHost(archive) {
  const { state, requests } = archive;
  return {
    play: (clip, at) => void archive.seek(at, { clip }),
    continuePlayback() {
      const at = archive.player.instant ?? state.requestedAt;
      if (at !== undefined) void archive.seek(at);
    },
    reading: () => archive.player.reading,
    onSettled() {
      if (!archive.player.reading) requests.release();
    },
    suspend() {
      const at = archive.player.presentedInstant ?? state.presentedAt ?? state.requestedAt;
      const snapshot = {
        playbackRevision: state.playbackRevision,
        at,
        clip: state.boundedClip,
        intent: archive.player.intent,
      };
      archive.player.prepareSeek();
      return () => {
        if (state.playbackRevision !== snapshot.playbackRevision || !validTime(snapshot.at)) return;
        archive.player.intent = snapshot.intent;
        void archive.seek(snapshot.at, { clip: snapshot.clip, force: true, restoring: true });
      };
    },
  };
}

/**
 * Reads the days beside the shown one from the lists that are already kept.
 * @template {import('./archive-controller.js').Target} T
 * @param {import('./archive-parts.js').Archive<T>} archive
 * @returns {Pick<Parameters<typeof import('./archive-neighbours.js').neighbourDays>[0], 'readClips' | 'readPeople'>}
 */
export function neighbourReads(archive) {
  const { state, requests, blocked } = archive;
  return {
    async readClips(date, signal) {
      if (!state.camera || blocked()) return;
      const result = await requests.lookupCache(state.camera, new URLSearchParams({ date }), signal);
      if (
        result.catalogStatus !== 'miss' &&
        result.date === date &&
        (!archive.events.scope || !result.catalogScope || result.catalogScope === archive.events.scope)
      )
        return result.clips;
    },
    async readPeople(date, clips, signal) {
      if (!state.camera) return [];
      return coveredPersonTimes(date, clips, (await archive.events.fetchDay(state.camera, date, signal)).events);
    },
  };
}
