// The schedules of the purifiers as the service keeps them.
import { array, bool, decode, num, object, str } from '../../../shared/ui/react/device-client.ts';
import { modeNames } from './contracts.ts';
import { coverage } from './controls.tsx';

export type ScheduleSettings = {
  mode: number;
  field?: 'favoriteLevel' | 'favoriteSpeed' | 'fanLevel' | 'manualLevel';
  value?: number;
};
export type ScheduleValue = {
  device: string;
  model: string;
  name: string;
  minute: number;
  date?: string | undefined;
  sensor?: string | undefined;
  threshold?: number | undefined;
  days: number;
  power: boolean;
  enabled: boolean;
  settings?: ScheduleSettings;
};
export type ScheduleRow = {
  id: string;
  value: ScheduleValue | null;
  revision: number;
  editId: string | null;
  pending: boolean;
  conflict: boolean;
  rejectedValue?: ScheduleValue | null;
  last?: { at: number; outcome: string } | null;
};
type ScheduleState = {
  dated?: boolean;
  configured: boolean;
  fresh: boolean;
  scheduleProtocol?: number;
  schedules: ScheduleRow[];
};
const scheduleSettings = (v: unknown): v is ScheduleSettings =>
  object(v) &&
  num(v.mode) &&
  Number.isInteger(v.mode) &&
  v.mode >= 0 &&
  v.mode <= 3 &&
  ((v.field === undefined && v.value === undefined) ||
    (num(v.value) &&
      Number.isInteger(v.value) &&
      ((v.mode === 2 &&
        ((v.field === 'favoriteLevel' && v.value >= 0 && v.value <= 11) ||
          (v.field === 'favoriteSpeed' && v.value >= 200 && v.value <= 2300))) ||
        (v.mode === 3 && (v.field === 'fanLevel' || v.field === 'manualLevel') && v.value >= 1 && v.value <= 3))));
const scheduleValue = (v: unknown): v is ScheduleValue =>
  object(v) &&
  str(v.device) &&
  str(v.model) &&
  str(v.name) &&
  num(v.minute) &&
  Number.isInteger(v.minute) &&
  v.minute >= 0 &&
  v.minute < 1440 &&
  num(v.days) &&
  Number.isInteger(v.days) &&
  v.days >= 1 &&
  v.days <= 127 &&
  ((v.sensor === undefined && v.threshold === undefined) ||
    (str(v.sensor) &&
      /^[a-f0-9]{8}$/.test(v.sensor) &&
      num(v.threshold) &&
      Number.isInteger(v.threshold) &&
      v.threshold >= 1 &&
      v.threshold <= 1000)) &&
  (v.date === undefined || (str(v.date) && /^\d{4}-\d{2}-\d{2}$/.test(v.date))) &&
  bool(v.power) &&
  bool(v.enabled) &&
  (v.settings === undefined || (v.power && scheduleSettings(v.settings)));
const scheduleRow = (v: unknown): v is ScheduleRow =>
  object(v) &&
  str(v.id) &&
  (v.value === null || scheduleValue(v.value)) &&
  num(v.revision) &&
  (v.editId === null || str(v.editId)) &&
  bool(v.pending) &&
  bool(v.conflict) &&
  (v.rejectedValue == null || scheduleValue(v.rejectedValue)) &&
  (v.last == null || (object(v.last) && num(v.last.at) && str(v.last.outcome)));
export const scheduleState = (v: unknown) =>
  decode<ScheduleState>(
    v,
    object(v) &&
      bool(v.configured) &&
      bool(v.fresh) &&
      (v.scheduleProtocol === undefined || num(v.scheduleProtocol)) &&
      array(v.schedules, scheduleRow),
  );
/** AirCare keeps the days as bits, and the first bit is Sunday. */
export const dayBit = (day: number) => 1 << ((day + 1) % 7);
export const scheduleTime = (minute: number) =>
  String(Math.floor(minute / 60)).padStart(2, '0') + ':' + String(minute % 60).padStart(2, '0');

export function scheduleSummary(value: ScheduleValue) {
  if (!value.power) return 'כיבוי';
  if (!value.settings) return 'הפעלה במצב הקיים';
  const { mode, field, value: strength } = value.settings;
  return (
    'הפעלה · ' +
    modeNames[mode] +
    (strength === undefined
      ? ''
      : field === 'favoriteSpeed'
        ? ` · ${strength} RPM`
        : field === 'favoriteLevel'
          ? ` · ${coverage(strength)}`
          : ` · דרגה ${strength}`)
  );
}
