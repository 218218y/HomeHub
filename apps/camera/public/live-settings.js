// The settings of the page, and what each of them changes.
import { orderCameraInventory } from './camera-inventory.js';
import { createServiceCheck } from './camera-service-check.js';
import { mountCameraAccount } from './camera-shell.js';
import { layoutLimit } from './layout-preference.js';
import { refreshCatalog } from './live-catalog.js';
import { cameraLayout, renderOrder, reorder, savePreferences } from './live-order.js';
import {
  announce,
  byId,
  camerasOf,
  devices,
  liveQualityPreference,
  page,
  pageView,
  preferences,
  xiaomiGroups,
} from './live-page.js';
import { reconcile, setWanted, syncPresentation, syncVisibility } from './live-player.js';
import { savePlaybackReport, saveTalkProbe } from './live-report.js';
import { applyLiveQuality, updateQuality, updateSizeAvailability, updateTile } from './live-tile.js';
import { mount } from './runtime.js';

const policies = new Set(['balanced', 'keep', 'economy']);
const engines = new Set(['go2rtc', 'xiaomi']);
const account = mountCameraAccount(byId('camera-account-controls'), mount, () => void refreshCatalog());

/** What the settings of the page do. @type {import('./camera-shell.js').SettingsActions} */
export const settingsActions = {
  columns(value) {
    reorder.cancel();
    preferences.columns = value;
    pageView.update({ columns: value });
    for (const camera of devices.values()) updateSizeAvailability(camera);
    cameraLayout.update();
    savePreferences('columns');
  },
  engine(value) {
    if (!engines.has(value)) return;
    preferences.engine = value;
    pageView.update({ engine: value });
    xiaomiGroups.clear();
    for (const camera of devices.values()) if (camera.wanted) setWanted(camera, true, true);
    savePreferences('engine');
    syncPresentation();
  },
  quality(value) {
    if (!page.canControl) return;
    const saved = liveQualityPreference.setAll(value);
    refreshLiveQualityPreferences(
      saved ? 'הבחירה הוחלה על כל המצלמות.' : 'הבחירה הוחלה בתצוגה זו, אך לא ניתן לשמור אותה בדפדפן.',
    );
  },
  dualView(value) {
    preferences.dualView = value;
    pageView.update({ dualView: value });
    savePreferences('dualView');
    syncPresentation();
  },
  audio(value) {
    preferences.audioByDefault = value;
    pageView.update({ audioByDefault: value });
    for (const camera of devices.values()) {
      camera.soundEnabled = value;
      camera.audioBlocked = false;
      updateTile(camera);
      if (camera.soundEnabled && camera.live && !camera.archivePaused) camera.player?.resume();
    }
    for (const review of page.cardReviews) if (review.group !== undefined) review.setDefaultAudio(value);
    savePreferences('audioByDefault');
  },
  volume(value) {
    preferences.volume = value;
    pageView.update({ volume: value });
    for (const item of devices.values()) {
      item.archiveVolume = undefined;
      updateTile(item);
    }
  },
  saveVolume: () => savePreferences('volume'),
  resume(value) {
    preferences.resumeSelection = value;
    pageView.update({ resumeSelection: value });
    if (!value) preferences.selected.clear();
    savePreferences('resumeSelection', 'selected');
  },
  policy(value) {
    if (!policies.has(value)) return;
    preferences.policy = value;
    pageView.update({ policy: value });
    savePreferences('policy');
    syncVisibility();
  },
  resetLayout() {
    preferences.order = [];
    preferences.columns = 'auto';
    preferences.large.clear();
    preferences.roomOrders = {};
    pageView.update({ columns: 'auto' });
    page.order = orderCameraInventory([...devices.values()], [], page.catalogOrder);
    renderOrder();
    for (const camera of devices.values()) updateTile(camera);
    cameraLayout.update();
    if (!savePreferences('order', 'columns', 'large', 'roomOrders')) return;
    announce('הפריסה אופסה');
  },
  reorder() {
    reorder.cancel();
    page.editing = !page.editing;
    pageView.update({ editing: page.editing });
    renderOrder();
    pageView.closeSettings(true);
  },
  loadLayout(name) {
    const layout = preferences.layouts.find(item => item.name === name);
    if (!layout) return;
    page.order = orderCameraInventory([...devices.values()], layout.order, page.catalogOrder);
    preferences.order = [...layout.order];
    preferences.columns = layout.columns;
    preferences.large = new Set(layout.large);
    if (layout.roomOrders) preferences.roomOrders = layout.roomOrders;
    pageView.update({ columns: layout.columns });
    renderOrder();
    for (const camera of devices.values()) updateTile(camera);
    cameraLayout.update();
    savePreferences('order', 'columns', 'large', 'roomOrders');
    reconcile();
  },
  saveLayout(name) {
    if (!name) return 'הזינו שם לפריסה.';
    if (!page.order.length) return 'טענו את תצוגת המצלמות לפני שמירת הפריסה.';
    if (preferences.layouts.length >= layoutLimit) return 'אפשר לשמור עד שש פריסות. מחקו פריסה כדי לשמור אחת חדשה.';
    if (preferences.layouts.some(layout => layout.name === name)) return 'כבר קיימת פריסה בשם הזה.';
    const layout = {
      name,
      columns: preferences.columns,
      order: camerasOf(page.order).map(camera => camera.layoutId),
      large: [...preferences.large],
      roomOrders: preferences.roomOrders,
    };
    preferences.layouts = [...preferences.layouts, layout];
    pageView.update({ layouts: preferences.layouts });
    if (!savePreferences('layouts')) return;
    announce('הפריסה נשמרה');
  },
  deleteLayout(name) {
    preferences.layouts = preferences.layouts.filter(layout => layout.name !== name);
    pageView.update({ layouts: preferences.layouts });
    if (!savePreferences('layouts')) return;
    announce('הפריסה השמורה נמחקה');
  },
  checkService: () => void serviceCheck.run(),
  playbackReport: savePlaybackReport,
  openAccount: () => account.open(),
  talkProbe: mode => {
    page.talkProbeMode = mode;
    pageView.update({ talkProbe: mode });
  },
  saveTalkProbe,
  recordAudio: value => {
    page.recordAudio = value;
    pageView.update({ recordAudio: value });
  },
};

export function refreshLiveQualityPreferences(message = '') {
  pageView.update({ quality: liveQualityPreference.defaultValue, qualityMessage: message });
  for (const camera of devices.values()) {
    updateQuality(camera);
    void applyLiveQuality(camera, true);
  }
}

export const serviceCheck = createServiceCheck({
  mount,
  update: state => pageView.update(state),
  active: () => page.active,
});
