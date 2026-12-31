import type { RuleApp, Value } from '../home-rules-contract.mts';

// A schedule that an application, or the device itself, keeps - in one form for all of them. The Hub reads and
// writes them where they are, so the home page and the page of the application show the same record.

export type Moment = { time: string; days: number } | { time: string; date: string };
export type HomeSchedule = {
  app: RuleApp;
  id: string;
  title: string;
  devices: string[];
  enabled: boolean;
  /** Null when it is written in a way that only its own page shows. */
  when: Moment | null;
  /** The hour at which the device is turned off again. */
  end?: string;
  /** What the device is told, or null when only the page of the application can show it. */
  set: Record<string, Value> | null;
  /** The name of the kept settings that are used. */
  profile?: string;
  note?: 'pending' | 'conflict' | 'paused' | 'skipping';
  next: number | null;
  /** What the home page may do with it. */
  manage: 'all' | 'switch' | 'none';
  /** The version that was shown. A change of another version is refused. */
  version: string;
};
export type ScheduleValue = {
  title: string;
  devices: string[];
  enabled: boolean;
  when: Moment;
  end?: string;
  set: Record<string, Value>;
};
export type ScheduleChange =
  | { do: 'create'; key: string; value: ScheduleValue }
  | { do: 'edit'; id: string; device: string; version: string; value: ScheduleValue }
  | { do: 'enable'; id: string; device: string; version: string; enabled: boolean }
  | { do: 'delete'; id: string; device: string; version: string };
export type ScheduleResult = { result: 'saved' } | { result: 'refused'; reason: string } | { result: 'unknown' };
