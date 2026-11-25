import { createMsePlayer } from './mse-player.js';
import { attachZoom } from './video-zoom.js';
import { bindMove, createArchive } from './camera-tools.js';

const byId = id => document.getElementById(id);
const grid = byId('camera-grid');
const template = byId('camera-template');
const devices = new Map();
const storageKey = 'camera-hub.layout.v1';
const columnOptions = new Set(['auto', '1', '2', '3', '4']);
const playbackClickDelay = 500;
const streamTimeout = 22000;
const preferences = readPreferences();
let order = [];
let focusId;
let soundId;
let dragId;
let fullscreenId;
let editing = false;
let refreshing = false;
let engineOffline = false;
let pageActive = true;
let queueTimer;
let modulePromise;
let moduleAttempt = 0;
let archiveGroup;
const archive = createArchive(byId('camera-archive'), group => {
  archiveGroup = group;
  syncCameraSessions();
});

function syncCameraSessions() {
  for (const camera of devices.values()) {
    if (isSuspended(camera) && camera.player) {
      clearPlayback(camera, true);
    }
    else {
      if (camera.native && camera.player) {
        const viewingArchive = isArchived(camera);
        if (camera.archivePaused !== viewingArchive) {
          camera.archivePaused = viewingArchive;
          if (viewingArchive) camera.player.video.pause();
          else camera.player.resume();
        }
      }
      updateTile(camera);
    }
  }
  reconcile();
}

function holdLastFrame(camera) {
  const video = camera.player.video;
  if (!video.videoWidth || !video.videoHeight) return;
  const frame = document.createElement('canvas');
  frame.width = Math.min(640, video.videoWidth);
  frame.height = Math.round(frame.width * video.videoHeight / video.videoWidth);
  frame.className = 'ptz-preview';
  frame.setAttribute('aria-hidden', 'true');
  try {
    frame.getContext('2d').drawImage(video, 0, 0, frame.width, frame.height);
  } catch {
    return;
  }
  camera.preview?.remove();
  camera.preview = frame;
  camera.layer.after(frame);
}

function isArchived(camera) {
  return archiveGroup !== undefined && camera.features?.group === archiveGroup;
}

function isSuspended(camera) {
  const focused = devices.get(fullscreenId || focusId);
  if (focused && usesNative(focused) && samePhysical(camera, focused)) return camera !== focused;
  return isArchived(camera);
}

function samePhysical(camera, other) {
  return camera.features?.group && camera.features.group === other.features?.group;
}

function usesNative(camera) {
  const expanded = camera.id === (fullscreenId || focusId);
  const needsSession = camera.id === focusId || camera.features?.move;
  return Boolean(expanded && needsSession && camera.features?.direct && !camera.nativeFailed &&
    (window.ManagedMediaSource || window.MediaSource));
}

function readPreferences() {
  try {
    const layout = JSON.parse(localStorage.getItem(storageKey));
    return {
      columns: columnOptions.has(layout?.columns) ? layout.columns : 'auto',
      order: Array.isArray(layout?.order) ? layout.order.filter(id => typeof id === 'string') : [],
      large: new Set(Array.isArray(layout?.large) ? layout.large : []),
    };
  } catch {
    return { columns: 'auto', order: [], large: new Set() };
  }
}

function savePreferences() {
  try {
    localStorage.setItem(storageKey, JSON.stringify({
      columns: preferences.columns,
      order: order.length ? order : preferences.order,
      large: Array.from(preferences.large),
    }));
  } catch {
    // Layout remains usable when browser storage is blocked.
  }
}

function icon(button, name) {
  button.querySelector('use').setAttribute('href', '/assets/icons.svg#' + name);
}

function label(button, text, name = '') {
  button.title = text;
  button.setAttribute('aria-label', name ? text + ' – ' + name : text);
}

function updateTile(camera) {
  const { card, buttons, name, wanted, player, error, live } = camera;
  if (camera.zoom) {
    const expanded = camera.id === (fullscreenId || focusId);
    if (!expanded && camera.zoomEnabled) camera.zoom.reset();
    camera.zoomEnabled = expanded;
    camera.layer.parentElement.classList.toggle('zoom-enabled', expanded);
  }
  const playable = wanted && !error;
  const state = error ? 'error' : live ? 'live' : player || camera.retryTimer ? 'loading' : playable ? 'waiting' : 'idle';
  const stateLabels = {
    error: 'החיבור נקטע', live: 'בשידור חי', loading: 'מתחבר…', waiting: 'ממתין לתצוגה', idle: 'מושהה',
  };
  card.dataset.state = state;
  card.dataset.size = preferences.large.has(camera.id) ? 'large' : 'regular';
  camera.status.textContent = isArchived(camera) && wanted ? 'מושהה לצפייה בהקלטות'
    : stateLabels[state];
  const showPad = Boolean(camera.features?.move && usesNative(camera));
  if (camera.pad.hidden !== !showPad) {
    camera.pad.hidden = !showPad;
    camera.pad.querySelector('.ptz-status').textContent = '';
  }
  const disabled = !camera.native || !live;
  for (const direction of camera.pad.querySelectorAll('button')) direction.disabled = disabled;
  camera.caption.textContent = error || (playable ? 'השהה' : 'נגן');
  icon(buttons.play, error ? 'refresh' : playable ? 'pause' : 'play');
  label(buttons.play, error ? 'נסה לנגן שוב' : playable ? 'השהה' : 'נגן', name);
  const hasSound = soundId === camera.id;
  icon(buttons.sound, hasSound ? 'volume' : 'mute');
  label(buttons.sound, hasSound ? 'השתק' : 'הפעל שמע', name);
  buttons.sound.disabled = !live;
  buttons.sound.setAttribute('aria-pressed', String(hasSound));
  label(buttons.size, preferences.large.has(camera.id) ? 'הקטן חלון' : 'הגדל חלון', name);
  icon(buttons.size, preferences.large.has(camera.id) ? 'narrow' : 'widen');
  buttons.size.setAttribute('aria-pressed', String(preferences.large.has(camera.id)));
  label(buttons.focus, 'פתח מצלמה', name);
  label(buttons.fullscreen, fullscreenId === camera.id ? 'צא ממסך מלא' : 'מסך מלא', name);
  icon(buttons.fullscreen, fullscreenId === camera.id ? 'fullscreen-exit' : 'fullscreen');
  if (player?.video) player.video.muted = !hasSound;
}

function updateToolbar() {
  const all = Array.from(devices.values());
  byId('start-all').disabled = engineOffline || !all.some(camera => !camera.wanted);
  byId('stop-all').disabled = !all.some(camera => camera.wanted);
  byId('refresh').disabled = refreshing;
  byId('reorder').disabled = !all.length || !!focusId;
}

function isDisplayed(camera) {
  const soloId = fullscreenId || focusId;
  return !document.hidden && (soloId ? soloId === camera.id : camera.inView);
}

function canStartPlayback(camera) {
  return camera.wanted && !camera.retryTimer && !isSuspended(camera) && pageActive && !engineOffline && isDisplayed(camera);
}

function updatePlaybackTimer(camera) {
  if (!camera.player || camera.live || camera.archivePaused || !isDisplayed(camera)) {
    clearTimeout(camera.streamTimer);
    camera.streamTimer = undefined;
  } else if (!camera.streamTimer) {
    const player = camera.player;
    camera.streamTimer = setTimeout(() => {
      camera.streamTimer = undefined;
      if (isDisplayed(camera)) recoverPlayback(camera, player);
    }, streamTimeout);
  }
}

function clearPlayback(camera, preserveSound = false) {
  const player = camera.player;
  camera.player = null;
  camera.native = false;
  camera.archivePaused = false;
  camera.live = false;
  clearTimeout(camera.stallTimer);
  clearTimeout(camera.stableTimer);
  camera.stallTimer = undefined;
  camera.stableTimer = undefined;
  updatePlaybackTimer(camera);
  if (!preserveSound && soundId === camera.id) soundId = undefined;
  if (!preserveSound) {
    camera.preview?.remove();
    camera.preview = undefined;
  }
  if (player) {
    player.ondisconnect();
    player.remove?.();
  }
  updateTile(camera);
}

function recoverPlayback(camera, player) {
  if (!camera.wanted || camera.player !== player) return;
  if (camera.native) {
    camera.nativeFailed = true;
    clearPlayback(camera, true);
    camera.retryTimer = setTimeout(() => {
      camera.retryTimer = undefined;
      reconcile();
    }, 500);
    return;
  }
  const delay = [750, 2000][camera.retries++];
  if (delay) {
    camera.retryTimer = setTimeout(() => {
      camera.retryTimer = undefined;
      reconcile();
    }, delay);
  } else {
    camera.wanted = false;
    camera.error = 'אין וידאו זמין. לחצו לניסיון נוסף.';
  }
  clearPlayback(camera, Boolean(delay));
  reconcile();
}

function loadPlayer() {
  if (!modulePromise) {
    modulePromise = import('/engine/video-rtc.js?load=' + moduleAttempt).then(({ VideoRTC }) => {
      customElements.define('camera-stream', VideoRTC);
    }).catch(error => {
      moduleAttempt++;
      modulePromise = undefined;
      throw error;
    });
  }
  return modulePromise;
}

async function mountPlayback(camera) {
  camera.mounting = true;
  try {
    const Mse = window.ManagedMediaSource || window.MediaSource;
    if (!Mse) await loadPlayer();
    if (!devices.has(camera.id) || !canStartPlayback(camera)) return;
    const native = usesNative(camera);
    const url = native ? '/api/devices/' + camera.id + '/session?view=' + camera.owner : '/stream?id=' + camera.id;
    const recover = () => recoverPlayback(camera, player);
    const player = camera.player = Mse
      ? createMsePlayer(Mse, camera.layer, url, () => isDisplayed(camera), recover, native)
      : document.createElement('camera-stream');
    camera.native = native;
    if (!Mse) {
      player.mode = 'webrtc';
      player.pcConfig.iceServers = [];
      player.visibilityCheck = false;
      player.DISCONNECT_TIMEOUT = 0;
      camera.layer.append(player);
      player.video.controls = false;
      player.video.muted = true;
      player.src = url;
    }
    const { video } = player;
    video.setAttribute('aria-label', camera.name);
    const whenStalled = () => {
      if (camera.player !== player || !camera.live || camera.stallTimer) return;
      clearTimeout(camera.stableTimer);
      camera.stableTimer = undefined;
      camera.stallTimer = setTimeout(() => {
        camera.stallTimer = undefined;
        if (camera.player !== player) return;
        camera.live = false;
        updatePlaybackTimer(camera);
        updateTile(camera);
        updateToolbar();
      }, 1600);
    };
    const whenPlaying = () => {
      if (camera.player !== player) return;
      camera.preview?.remove();
      camera.preview = undefined;
      clearTimeout(camera.stallTimer);
      camera.stallTimer = undefined;
      if (!camera.stableTimer && camera.retries) {
        camera.stableTimer = setTimeout(() => {
          camera.stableTimer = undefined;
          camera.retries = 0;
        }, 8000);
      }
      if (camera.live) return;
      camera.live = true;
      updatePlaybackTimer(camera);
      updateTile(camera);
      updateToolbar();
    };
    video.addEventListener('playing', whenPlaying);
    video.addEventListener('timeupdate', () => {
      if (!video.paused && !video.seeking && video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) whenPlaying();
    });
    video.addEventListener('waiting', whenStalled);
    video.addEventListener('error', recover);
    updateTile(camera);
  } catch {
    if (canStartPlayback(camera)) recoverPlayback(camera, camera.player);
  } finally {
    camera.mounting = false;
    reconcile();
  }
}

function reconcile() {
  for (const camera of devices.values()) {
    if (camera.player && (!camera.wanted || !pageActive)) clearPlayback(camera);
    else {
      const displayed = isDisplayed(camera);
      if (displayed && !camera.displayed && !camera.archivePaused) camera.player?.resume?.();
      camera.displayed = displayed;
      updatePlaybackTimer(camera);
    }
  }
  updateToolbar();
  if (queueTimer || !order.some(id => {
    const camera = devices.get(id);
    return canStartPlayback(camera) && !camera.player && !camera.mounting;
  })) return;

  queueTimer = setTimeout(() => {
    queueTimer = undefined;
    const camera = order.map(id => devices.get(id)).find(item =>
      canStartPlayback(item) && !item.player && !item.mounting);
    if (camera) void mountPlayback(camera);
    reconcile();
  }, 160);
}

function setWanted(camera, wanted) {
  clearTimeout(camera.playClickTimer);
  if (!wanted || !camera.wanted) {
    clearTimeout(camera.retryTimer);
    camera.retryTimer = undefined;
    camera.retries = 0;
    if (!wanted) {
      if (soundId === camera.id) soundId = undefined;
      camera.preview?.remove();
      camera.preview = undefined;
    }
  }
  camera.wanted = wanted;
  camera.error = undefined;
  updateTile(camera);
}

function setFocus(id) {
  const previous = focusId;
  focusId = id;
  if (id) {
    const camera = devices.get(id);
    camera.nativeFailed = false;
    setWanted(camera, true);
  }
  byId('focus-bar').hidden = !id;
  byId('reorder-hint').hidden = !editing || !!id;
  grid.classList.toggle('is-focused', !!id);
  for (const camera of devices.values()) {
    camera.card.hidden = !!id && camera.id !== id;
  }
  syncPresentation();
  if (id) {
    byId('leave-focus').focus({ preventScroll: true });
    grid.scrollIntoView({ block: 'nearest' });
  } else if (previous && devices.has(previous)) {
    devices.get(previous).buttons.focus.focus();
  }
}

function syncPresentation() {
  for (const camera of devices.values()) {
    if (!camera.player || camera.native === usesNative(camera)) continue;
    holdLastFrame(camera);
    clearPlayback(camera, true);
  }
  syncCameraSessions();
}

async function toggleFullscreen(camera) {
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else {
      if (focusId !== camera.id) camera.nativeFailed = false;
      await camera.card.requestFullscreen();
      setWanted(camera, true);
      reconcile();
    }
  } catch {
    setFocus(camera.id);
  }
}

const observer = new IntersectionObserver(entries => {
  for (const entry of entries) {
    const camera = devices.get(entry.target.dataset.id);
    if (camera) camera.inView = entry.isIntersecting;
  }
  reconcile();
}, { threshold: 0.01 });

function buildCard(id, name) {
  const card = template.content.firstElementChild.cloneNode(true);
  const displayName = name.replaceAll('_', ' ');
  const camera = {
    id, name: displayName, card, wanted: false, live: false, inView: false, player: null, retries: 0,
    owner: crypto.randomUUID(),
    pad: card.querySelector('.ptz-controls'),
    layer: card.querySelector('.video-layer'),
    status: card.querySelector('.status-text'),
    caption: card.querySelector('.playback-caption'),
    buttons: Object.fromEntries(Array.from(card.querySelectorAll('[data-action]'), button => [button.dataset.action, button])),
  };
  card.dataset.id = id;
  const title = card.querySelector('h2');
  title.textContent = displayName;
  title.title = displayName;
  if (!document.fullscreenEnabled) camera.buttons.fullscreen.hidden = true;
  const { buttons } = camera;
  buttons.play.addEventListener('click', event => {
    const wanted = !camera.wanted;
    const applyPlayback = () => {
      setWanted(camera, wanted);
      reconcile();
    };
    if (!document.fullscreenEnabled || event.detail === 0 || event.pointerType === 'touch') {
      applyPlayback();
    } else if (event.detail === 1) {
      // Mouse double-clicks on the overlay belong to fullscreen.
      clearTimeout(camera.playClickTimer);
      camera.playClickTimer = setTimeout(applyPlayback, playbackClickDelay);
    }
  });
  const screen = camera.layer.parentElement;
  camera.zoom = attachZoom(screen, camera.layer, () => camera.zoomEnabled && camera.live);
  if (document.fullscreenEnabled) {
    screen.classList.add('fullscreen-gesture');
    screen.addEventListener('dblclick', event => {
      if (event.target.closest('.open-camera, .ptz-controls, .zoom-reset')) return;
      event.preventDefault();
      clearTimeout(camera.playClickTimer);
      void toggleFullscreen(camera);
    });
  }
  buttons.sound.addEventListener('click', () => {
    const previous = devices.get(soundId);
    soundId = soundId === id ? undefined : id;
    if (previous) updateTile(previous);
    updateTile(camera);
  });
  buttons.size.addEventListener('click', () => {
    if (preferences.large.has(id)) preferences.large.delete(id);
    else preferences.large.add(id);
    savePreferences();
    updateTile(camera);
  });
  buttons.focus.addEventListener('click', () => setFocus(focusId === id ? undefined : id));
  buttons.fullscreen.addEventListener('click', () => void toggleFullscreen(camera));
  label(buttons.archive, 'הקלטות מכרטיס הזיכרון', displayName);
  bindMove(camera);
  buttons.archive.addEventListener('click', () => {
    if (fullscreenId === id && focusId !== id) setFocus(id);
    void archive.open(camera);
  });
  label(buttons.previous, 'הזז לפני המצלמה הקודמת', displayName);
  label(buttons.next, 'הזז אחרי המצלמה הבאה', displayName);
  buttons.previous.addEventListener('click', () => moveCamera(id, order[order.indexOf(id) - 1]));
  buttons.next.addEventListener('click', () => moveCamera(id, order[order.indexOf(id) + 1]));
  card.querySelector('.reorder-grip').addEventListener('dragstart', event => {
    dragId = id;
    event.dataTransfer.setData('text/plain', id);
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setDragImage(card, 25, 25);
    card.classList.add('dragging');
  });
  card.addEventListener('dragend', () => {
    dragId = undefined;
    card.classList.remove('dragging');
    grid.querySelectorAll('.drop-target').forEach(tile => tile.classList.remove('drop-target'));
  });
  card.addEventListener('dragover', event => {
    if (dragId && dragId !== id) {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      card.classList.add('drop-target');
    }
  });
  card.addEventListener('dragleave', event => {
    if (!card.contains(event.relatedTarget)) card.classList.remove('drop-target');
  });
  card.addEventListener('drop', event => {
    event.preventDefault();
    card.classList.remove('drop-target');
    moveCamera(dragId, id);
  });
  updateTile(camera);
  observer.observe(card);
  return camera;
}

function renderOrder() {
  order.forEach((id, index) => {
    const camera = devices.get(id);
    const reference = grid.children[index] || null;
    if (camera.card !== reference) {
      if (camera.card.parentElement === grid && typeof grid.moveBefore === 'function') {
        grid.moveBefore(camera.card, reference);
      } else {
        grid.insertBefore(camera.card, reference);
      }
    }
    camera.buttons.previous.disabled = index === 0;
    camera.buttons.next.disabled = index === order.length - 1;
  });
}

function moveCamera(id, targetId) {
  if (!devices.has(id) || !devices.has(targetId) || id === targetId) return;
  const activeControl = document.activeElement;
  const destination = order.indexOf(targetId);
  order.splice(order.indexOf(id), 1);
  order.splice(destination, 0, id);
  savePreferences();
  renderOrder();
  if (activeControl instanceof HTMLButtonElement && activeControl.disabled) {
    const { previous, next } = devices.get(id).buttons;
    (activeControl === previous ? next : previous).focus();
  }
  byId('layout-announcement').textContent = devices.get(id).name + ' · מיקום ' + (destination + 1);
}

async function refreshCatalog() {
  if (refreshing) return;
  refreshing = true;
  const status = byId('catalog-status');
  status.className = 'sr-only';
  status.textContent = 'טוען רשימת מצלמות…';
  byId('refresh').disabled = true;
  try {
    const response = await fetch('/api/cameras', { signal: AbortSignal.timeout(4500) });
    if (!response.ok) throw new Error('Catalog request failed');
    const { cameras } = await response.json();
    engineOffline = false;
    const available = new Set(cameras.map(camera => camera.id));
    for (const [id, camera] of devices) {
      if (available.has(id)) continue;
      observer.unobserve(camera.card);
      clearTimeout(camera.playClickTimer);
      clearTimeout(camera.retryTimer);
      clearPlayback(camera);
      camera.card.remove();
      devices.delete(id);
    }
    for (const { id, name } of cameras) {
      if (!devices.has(id)) {
        const camera = buildCard(id, name);
        camera.card.hidden = !!focusId;
        devices.set(id, camera);
      }
    }
    const ordered = (order.length ? order : preferences.order).filter(id => available.has(id));
    order = Array.from(new Set([...ordered, ...available]));
    renderOrder();
    try {
      const options = await fetch('/api/device-capabilities', { signal: AbortSignal.timeout(4500) });
      if (!options.ok) throw new Error('Device capabilities unavailable');
      const features = new Map((await options.json()).devices.map(entry => [entry.id, entry]));
      for (const camera of devices.values()) {
        camera.features = features.get(camera.id);
        camera.buttons.archive.hidden = !camera.features?.recordings;
      }
      syncPresentation();
    } catch {
      // Keep previously discovered capabilities when the optional request fails.
    }
    status.textContent = '';
    if (focusId && !devices.has(focusId)) setFocus(undefined);
    byId('empty').hidden = !!order.length;
    byId('empty-title').textContent = 'אין ערוצים מוגדרים';
    byId('empty-detail').textContent = 'לאחר הוספת מצלמות ל־go2rtc, רעננו את הרשימה.';
  } catch {
    engineOffline = true;
    status.className = order.length ? 'workspace-note' : 'sr-only';
    status.textContent = order.length ? 'go2rtc אינו זמין כרגע' : '';
    byId('empty').hidden = !!order.length;
    byId('empty-title').textContent = 'לא ניתן להתחבר ל־go2rtc';
    byId('empty-detail').textContent = 'הפעילו את Start.cmd במחשב ונסו שוב.';
  } finally {
    refreshing = false;
    reconcile();
  }
}

byId('columns').value = preferences.columns;
grid.dataset.columns = preferences.columns;
byId('columns').addEventListener('change', event => {
  preferences.columns = event.target.value;
  grid.dataset.columns = preferences.columns;
  savePreferences();
});
byId('reorder').addEventListener('click', event => {
  editing = !editing;
  event.currentTarget.setAttribute('aria-pressed', String(editing));
  event.currentTarget.title = editing ? 'סיום סידור מצלמות' : 'סידור מצלמות';
  byId('reorder-hint').hidden = !editing;
  grid.classList.toggle('is-editing', editing);
});
byId('start-all').addEventListener('click', () => {
  if (focusId) setFocus(undefined);
  for (const camera of devices.values()) setWanted(camera, true);
  reconcile();
});
byId('stop-all').addEventListener('click', () => {
  for (const camera of devices.values()) setWanted(camera, false);
  reconcile();
});
byId('leave-focus').addEventListener('click', () => setFocus(undefined));
byId('refresh').addEventListener('click', refreshCatalog);
byId('try-again').addEventListener('click', refreshCatalog);
document.addEventListener('visibilitychange', reconcile);
window.addEventListener('focus', () => {
  for (const camera of devices.values()) {
    if (isDisplayed(camera) && !camera.archivePaused) camera.player?.resume?.();
  }
});
document.addEventListener('fullscreenchange', () => {
  fullscreenId = document.fullscreenElement?.dataset.id;
  syncPresentation();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && focusId && !fullscreenId && !archive.active) setFocus(undefined);
});
window.addEventListener('pagehide', () => {
  pageActive = false;
  clearTimeout(queueTimer);
  queueTimer = undefined;
  for (const camera of devices.values()) {
    clearTimeout(camera.playClickTimer);
    clearTimeout(camera.retryTimer);
    camera.retryTimer = undefined;
    camera.displayed = false;
    if (camera.player) clearPlayback(camera);
  }
});
window.addEventListener('pageshow', event => {
  pageActive = true;
  if (event.persisted) reconcile();
});
void refreshCatalog();
