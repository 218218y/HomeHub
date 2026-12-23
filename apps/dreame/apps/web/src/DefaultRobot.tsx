import { useState } from 'react';
import type { Device } from '../../../packages/api-contracts';
import { decodeBootstrap, decodeDefaultDevice, type DefaultDevice } from '../../../packages/api-contracts/decode';
import type { TextKey } from '../../../packages/i18n';
import { ApiError, read } from './api';

type Props = {
  devices: Device[];
  value: DefaultDevice;
  csrf: string;
  disabled: boolean;
  t: (key: TextKey) => string;
  onChange: (value: DefaultDevice) => void;
  onNotice: (message: TextKey) => void;
};

// The robot a browser opens when neither its tab nor the browser has chosen
// one, on every computer of the home. Changing it switches nothing on this
// page and sends nothing to a robot.
export function DefaultRobot({ devices, value, csrf, disabled, t, onChange, onNotice }: Props) {
  const [busy, setBusy] = useState(false);
  const listed = devices.some(device => device.id === value.id);
  async function choose(id: string | null) {
    if (busy) return;
    setBusy(true);
    try {
      onChange(await read('/default-device', decodeDefaultDevice, 'POST', { id, expected: value.id }, csrf));
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        // Changed elsewhere meanwhile, or the account was busy: show what is saved now.
        const current = await read('/session', decodeBootstrap).catch(() => undefined);
        if (current?.defaultDevice) onChange(current.defaultDevice);
        onNotice('defaultRobotChanged');
      } else {
        onNotice(error instanceof ApiError && error.status === 403 ? (error.message as TextKey) : 'defaultRobotError');
      }
    } finally {
      setBusy(false);
    }
  }
  return (
    <label className="device-picker">
      <span>{t('defaultRobot')}</span>
      <select
        value={listed && value.id ? value.id : ''}
        disabled={disabled || busy}
        onChange={event => void choose(event.target.value || null)}
      >
        <option value="">{t('noDefaultRobot')}</option>
        {devices.map(device => (
          <option key={device.id} value={device.id} dir="auto">
            {device.name}
          </option>
        ))}
      </select>
      <small role={value.conflict ? 'status' : undefined}>
        {t(value.conflict ? 'defaultRobotConflict' : 'defaultRobotHint')}
      </small>
    </label>
  );
}
