import type { DeviceSettings } from '../../../../packages/api-contracts';
import type { TextKey } from '../../../../packages/i18n';

type Named =
  | 'mopPressure'
  | 'mopTemperature'
  | 'carpetStrategy'
  | 'waterTemperature'
  | 'mopWashLevel'
  | 'carpetSensitivity'
  | 'mopExtendFrequency'
  | 'mopPadSwing'
  | 'autoRecleaning';

/** The text of every named value, by setting. */
export const levelNames = {
  mopPressure: { light: 'mopPressureLight', normal: 'mopPressureNormal' },
  mopTemperature: { normal: 'mopTemperatureNormal', warm: 'mopTemperatureWarm' },
  carpetStrategy: {
    avoid: 'carpetStrategyAvoid',
    adaptive: 'carpetStrategyAdaptive',
    removeMop: 'carpetStrategyRemoveMop',
  },
  waterTemperature: {
    normal: 'washTemperatureNormal',
    mild: 'washTemperatureMild',
    warm: 'washTemperatureWarm',
    hot: 'washTemperatureHot',
  },
  mopWashLevel: { waterSaving: 'mopWashWaterSaving', daily: 'mopWashDaily', deep: 'mopWashDeep' },
  carpetSensitivity: { low: 'carpetSensitivityLow', medium: 'carpetSensitivityMedium', high: 'carpetSensitivityHigh' },
  mopExtendFrequency: { standard: 'mopExtendStandard', intelligent: 'mopExtendIntelligent', high: 'mopExtendHigh' },
  mopPadSwing: { off: 'mopSwingOff', auto: 'mopSwingAuto', daily: 'mopSwingDaily', weekly: 'mopSwingWeekly' },
  autoRecleaning: { off: 'secondCleaningOff', deepMode: 'secondCleaningDeep', allModes: 'secondCleaningAll' },
} as const satisfies { [K in Named]: Record<NonNullable<DeviceSettings[K]>, TextKey> };
