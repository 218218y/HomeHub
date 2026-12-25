import type { ReactNode } from 'react';
import type { DeviceSetting, DeviceSettings, Receipt } from '../../../../packages/api-contracts';
import type { TextKey } from '../../../../packages/i18n';
import type { RobotSettingGroupId } from '../robotSettingsGroups';

export type RobotSettingsProps = {
  settings?: DeviceSettings;
  disabled: boolean;
  idle: boolean;
  savedMapReady: boolean;
  t: (key: TextKey) => string;
  save: (setting: DeviceSetting) => Promise<Receipt | undefined>;
};

/** What a row of the settings needs in order to show itself and to send a change. */
export type RowProps = Pick<RobotSettingsProps, 'disabled' | 't' | 'save'>;

/**
 * One entry of the settings. It owns its placement and its searchable labels. A group never grants a
 * capability and never changes what a command carries or when a control is disabled.
 */
export type SettingEntry = {
  group: RobotSettingGroupId;
  id: string;
  keys: readonly TextKey[];
  content: ReactNode;
  /** The robot takes this change only while it is idle. */
  whenIdle: boolean;
};
