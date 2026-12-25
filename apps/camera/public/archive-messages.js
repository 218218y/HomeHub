// What the workspace tells the viewer, and what it offers next: a later recording, or the clip to save.

import { validTime } from './archive-parts.js';

/** @template {import('./archive-controller.js').Target} T @param {import('./archive-parts.js').Archive<T>} archive */
export function archiveMessages(archive) {
  const { state, gap, status, requests, claim } = archive;

  /** @param {number | undefined} at @param {number} after */
  function offer(at, after) {
    state.nextAt = validTime(at) && at > after ? at : undefined;
    gap.hidden = state.nextAt === undefined;
  }

  /** @param {string | null} text */
  function setNotice(text, important = false) {
    status.toggleAttribute('data-important', important);
    status.textContent = text;
  }

  function clearSkipNotice() {
    clearTimeout(state.skipNoticeTimer);
    state.skipNoticeTimer = undefined;
    if (state.skipNotice === undefined) return;
    if (status.textContent === state.skipNotice) status.textContent = '';
    state.skipNotice = undefined;
    archive.presentation.announce('');
  }

  /** @param {import('./archive-contracts.js').Clip | undefined} clip @param {number} [offset] */
  function selectClip(clip, offset, explicit = false, userChoice = false) {
    if (!archive.exportStrip) return;
    const target = state.camera;
    const path = clip && target && requests.pathFor(target) + '/' + clip.start;
    archive.exportStrip[userChoice ? 'choose' : 'select'](clip, offset, {
      explicit,
      path,
      owner: replace => {
        if (!target || state.camera !== target) throw new DOMException('Camera changed', 'AbortError');
        claim?.(target.features?.group);
        return requests.ownerFor(target, replace);
      },
    });
  }

  return { offer, setNotice, clearSkipNotice, selectClip };
}
