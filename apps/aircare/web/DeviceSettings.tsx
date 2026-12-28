import { useState } from 'react';
import { HomeShortcutSettings } from '../../../shared/ui/react/HomeShortcuts.tsx';
import { DeviceDialog } from '../../../shared/ui/react/device-ui.tsx';
import type { Device } from './contracts.ts';

export function DeviceSettings({
  device,
  devices,
  control,
  busy,
  close,
  reconnect,
  edit,
  remove,
}: {
  device: Device;
  devices: Device[];
  control: boolean;
  busy: boolean;
  close: () => void;
  reconnect: () => void;
  edit: () => void;
  remove: () => void;
}) {
  const [confirm, setConfirm] = useState(false);
  return (
    <DeviceDialog title={control ? 'ניהול חיבור המטהר' : 'קיצורים ופרטי המטהר'} close={close}>
      <HomeShortcutSettings devices={devices} />
      <p dir="ltr" className="model">
        {device.model} · {device.ip}
      </p>
      {control && (
        <div className="actions">
          <button
            onClick={() => {
              close();
              reconnect();
            }}
          >
            עדכון חיבור מחשבון Xiaomi
          </button>
          <button
            onClick={() => {
              close();
              edit();
            }}
          >
            עדכון כתובת או אסימון ידנית
          </button>
          {confirm ? (
            <button disabled={busy} onClick={() => remove()}>
              אישור הסרה מ־HomeHub
            </button>
          ) : (
            <button onClick={() => setConfirm(true)}>הסרת מטהר</button>
          )}
        </div>
      )}
    </DeviceDialog>
  );
}
