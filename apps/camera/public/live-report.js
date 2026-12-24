// Files for diagnosis: how playback went, and a sample of a conversation.
import { readJson } from './bounded-json.js';
import { camerasOf, devices, page } from './live-page.js';
import { settings } from './live-settings.js';
import { addPlaybackTotals, playbackMetrics } from './playback-metrics.js';
import { mount } from './runtime.js';

/**
 * @typedef {import('./live-page.js').Timer} Timer
 */

/** @type {unknown} */
let talkProbe;
/** @type {Timer | undefined} */
let talkProbeTimer;
export function discardTalkProbe() {
  clearTimeout(talkProbeTimer);
  talkProbe = undefined;
  settings.update({ talkProbeAvailable: false });
}
/** @param {unknown} probe */
export function receiveTalkProbe(probe) {
  if (!page.active) return;
  discardTalkProbe();
  talkProbe = probe;
  settings.update({ talkProbeAvailable: true });
  talkProbeTimer = setTimeout(discardTalkProbe, 120000);
}
export function saveTalkProbe() {
  if (!talkProbe) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(talkProbe)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'homehub-talk-lab.json';
  link.click();
  discardTalkProbe();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
export async function savePlaybackReport() {
  if (page.playbackRequest || !page.active) return;
  const channels = camerasOf(page.order).flatMap((camera, index) => {
    const metrics = camera.player ? playbackMetrics(camera) : camera.lastPlayback;
    if (!metrics || !camera.playbackTotals) return [];
    const totals = { ...camera.playbackTotals, failures: { ...camera.playbackTotals.failures } };
    if (camera.player) addPlaybackTotals(totals, metrics);
    return [
      {
        slot: index + 1,
        active: Boolean(camera.player),
        ...metrics,
        totals,
        talk: camera.talk.metrics(),
        previousAttempt: camera.player ? (camera.lastPlayback ?? null) : null,
      },
    ];
  });
  const request = new AbortController();
  page.playbackRequest = request;
  settings.update({ playbackBusy: true });
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(4500)]);
    const go2rtcVersion = await fetch(mount + '/health', { signal })
      .then(response => (response.ok ? readJson(response, signal, 256 * 1024) : null))
      .then(health => {
        const version = /** @type {{go2rtc?: {version?: string | null}} | null} */ (health)?.go2rtc?.version ?? '';
        return /^v?\d+(?:\.\d+){1,3}$/.test(version) ? version : null;
      })
      .catch(() => null);
    if (request.signal.aborted) return;
    const batch = page.allStreams
      ? {
          firstMs: page.allStreams.firstMs,
          allMs: page.allStreams.allMs,
          requested: page.allStreams.requested,
          eligible: page.allStreams.eligible,
          unavailable: page.allStreams.requested - page.allStreams.eligible - page.allStreams.alternates,
          alternateLenses: page.allStreams.alternates,
          blocked: [...page.allStreams.remaining].filter(id => devices.get(id)?.recoveryBlocked).length,
          presented: page.allStreams.eligible - page.allStreams.remaining.size,
          cancelled: page.allStreams.cancelled,
        }
      : null;
    const report = {
      schemaVersion: 2,
      go2rtcVersion,
      catalogReadyMs: page.catalogReadyMs,
      firstLiveFrameMs: page.firstLiveFrameMs,
      batch,
      activePlayers: channels.filter(channel => channel.active).length,
      channels,
    };
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
    link.download = 'homehub-camera-playback.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 5000);
  } finally {
    if (page.playbackRequest === request) {
      page.playbackRequest = undefined;
      settings.update({ playbackBusy: false });
    }
  }
}
