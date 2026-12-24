// The settings of the page, and what each of them changes.
import { orderCameraInventory } from './camera-inventory.js';
import { createServiceCheck } from './camera-service-check.js';
import { mountCameraAccount, mountCameraSettings } from './camera-shell.js';
import { layoutLimit } from './layout-preference.js';
import { refreshCatalog } from './live-catalog.js';
import { cameraLayout, renderOrder, reorder, savePreferences } from './live-order.js';
import { byId, camerasOf, devices, grid, liveQualityPreference, page, preferences, xiaomiGroups } from './live-page.js';
import { reconcile, setWanted, syncPresentation, syncVisibility } from './live-player.js';
import { savePlaybackReport, saveTalkProbe } from './live-report.js';
import { applyLiveQuality, updateQuality, updateSizeAvailability, updateTile } from './live-tile.js';
import { mount } from './runtime.js';

const policies = new Set(['balanced', 'keep', 'economy']);
const engines = new Set(['go2rtc', 'xiaomi']);
const account = mount ? undefined : mountCameraAccount(byId('camera-account-controls'), () => void refreshCatalog());
export const settings = mountCameraSettings(
  byId('camera-settings-controls'),
  byId('camera-columns-controls'),
  {
    columns: preferences.columns,
    engine: preferences.engine,
    policy: preferences.policy,
    audioByDefault: preferences.audioByDefault,
    volume: preferences.volume,
    dualView: preferences.dualView,
    resumeSelection: preferences.resumeSelection,
    layouts: preferences.layouts,
    quality: liveQualityPreference.defaultValue,
    canControl: page.canControl,
    localAccount: !!account,
  },
  {
    columns(value) {
      reorder.cancel();
      preferences.columns = grid.dataset.columns = value;
      settings.update({ columns: value });
      for (const camera of devices.values()) updateSizeAvailability(camera);
      cameraLayout.update();
      savePreferences();
    },
    engine(value) {
      if (!engines.has(value)) return;
      preferences.engine = value;
      settings.update({ engine: value });
      xiaomiGroups.clear();
      for (const camera of devices.values()) if (camera.wanted) setWanted(camera, true, true);
      savePreferences();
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
      settings.update({ dualView: value });
      savePreferences();
      syncPresentation();
    },
    audio(value) {
      preferences.audioByDefault = value;
      settings.update({ audioByDefault: value });
      for (const camera of devices.values()) {
        camera.soundEnabled = value;
        camera.audioBlocked = false;
        updateTile(camera);
        if (camera.soundEnabled && camera.live && !camera.archivePaused) camera.player?.resume();
      }
      if (page.cardReview?.claimed) page.cardReview.setDefaultAudio(value);
      savePreferences();
    },
    volume(value) {
      preferences.volume = value;
      settings.update({ volume: value });
      for (const item of devices.values()) {
        item.archiveVolume = undefined;
        updateTile(item);
      }
    },
    saveVolume: savePreferences,
    resume(value) {
      preferences.resumeSelection = value;
      settings.update({ resumeSelection: value });
      if (!value) preferences.selected.clear();
      savePreferences();
    },
    policy(value) {
      if (!policies.has(value)) return;
      preferences.policy = value;
      settings.update({ policy: value });
      savePreferences();
      syncVisibility();
    },
    resetLayout() {
      preferences.columns = grid.dataset.columns = 'auto';
      preferences.large.clear();
      preferences.roomOrders = {};
      settings.update({ columns: 'auto' });
      page.order = orderCameraInventory([...devices.values()], [], page.catalogOrder);
      renderOrder();
      for (const camera of devices.values()) updateTile(camera);
      cameraLayout.update();
      savePreferences();
      byId('layout-announcement').textContent = 'הפריסה אופסה';
    },
    reorder() {
      page.editing = !page.editing;
      settings.update({ editing: page.editing });
      byId('reorder-hint').hidden = !page.editing;
      grid.classList.toggle('is-editing', page.editing);
      renderOrder();
      settings.close(true);
    },
    loadLayout(name) {
      const layout = preferences.layouts.find(item => item.name === name);
      if (!layout) return;
      page.order = orderCameraInventory([...devices.values()], layout.order, page.catalogOrder);
      preferences.columns = grid.dataset.columns = layout.columns;
      preferences.large = new Set(layout.large);
      if (layout.roomOrders) preferences.roomOrders = layout.roomOrders;
      settings.update({ columns: layout.columns });
      renderOrder();
      for (const camera of devices.values()) updateTile(camera);
      cameraLayout.update();
      savePreferences();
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
      settings.update({ layouts: preferences.layouts });
      savePreferences();
      byId('layout-announcement').textContent = 'הפריסה נשמרה';
    },
    deleteLayout(name) {
      preferences.layouts = preferences.layouts.filter(layout => layout.name !== name);
      settings.update({ layouts: preferences.layouts });
      savePreferences();
      byId('layout-announcement').textContent = 'הפריסה השמורה נמחקה';
    },
    checkService: () => void serviceCheck.run(),
    playbackReport: savePlaybackReport,
    openAccount: () => account?.open(),
    talkProbe: mode => {
      page.talkProbeMode = mode;
      settings.update({ talkProbe: mode });
    },
    saveTalkProbe,
    recordAudio: value => {
      page.recordAudio = value;
      settings.update({ recordAudio: value });
    },
  },
);

export function refreshLiveQualityPreferences(message = '') {
  settings.update({ quality: liveQualityPreference.defaultValue, qualityMessage: message });
  for (const camera of devices.values()) {
    camera.quality.setValue(liveQualityPreference.valueFor(camera.layoutId));
    updateQuality(camera);
    void applyLiveQuality(camera, true);
  }
}

export const serviceCheck = createServiceCheck({
  mount,
  update: state => settings.update(state),
  active: () => page.active,
});
