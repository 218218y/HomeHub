import type { FloorActivity, Snapshot } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';

type Step = { state: 'done' | 'current' | 'next'; activity?: FloorActivity };
export type CleaningView = {
  title: TextKey;
  tone: 'active' | 'paused' | 'alert';
  note?: TextKey;
  activity?: FloorActivity;
  stage?: number;
  stages?: number;
  /** Percent of the current stage, as the robot reported it or as the map shows it. */
  percent?: number;
  /** The robot reported no percentage, and this one is the part of the floor that it covered. */
  estimated: boolean;
  /** Every stage weighs the same here, so this is an estimate. */
  overall?: number;
  steps: Step[];
};

const titles = {
  sweep: 'sweep',
  mop: 'mop',
  both: 'both',
  sweepThenMop: 'sweepThenMop',
  cleanGenius: 'cleanGenius',
  customized: 'customizedCleaning',
  shortcut: 'cleaningProgramShortcut',
  schedule: 'cleaningProgramSchedule',
} as const satisfies Record<string, TextKey>;
const stationNotes: Record<string, TextKey> = {
  stationWashing: 'stationWashing',
  stationRinsing: 'stationRinsing',
  stationDrying: 'stationDrying',
  stationPaused: 'stationPaused',
  stationReturning: 'stationReturning',
};

function phaseNote({ phase, stationStatus }: Snapshot): TextKey | undefined {
  if (phase === 'stationBusy') return stationNotes[stationStatus ?? ''] ?? 'stationBusy';
  return phase === 'paused' || phase === 'returning' || phase === 'error' || phase === 'docked' ? phase : undefined;
}

/** What the progress card says. A stage, a percentage or a program that was not reported is left out. */
export function cleaningView(snapshot: Snapshot, coordinatedFresh: boolean): CleaningView | undefined {
  const shared = snapshot.sharedRun && !snapshot.sharedRun.mapHold ? snapshot.sharedRun : undefined;
  const run = shared ?? snapshot.localRun ?? undefined;
  const task = snapshot.cleaningTask ?? undefined;
  const job = snapshot.cleaningJob === true;
  if (!run && !job && !task) return;
  const online = snapshot.connection === 'online';
  const runKnown = !shared || coordinatedFresh;
  // Between two stages of a coordinated run the robot still shows the previous one.
  const running =
    !shared ||
    (coordinatedFresh && shared.state === 'dispatching' && !shared.startUnconfirmed && !shared.stationPending);
  const live = job && online && running;
  const done = !run && online && task?.stageDone === true;
  const stage = run ? (runKnown ? run.stage + 1 : undefined) : online ? (task?.stage ?? undefined) : undefined;
  const stages = run?.total ?? (online ? task?.stages : undefined) ?? undefined;
  const program = run ? run.program : online ? task?.program : undefined;
  const reported = done ? 100 : live ? (snapshot.cleaningProgress ?? undefined) : undefined;
  const percent = reported ?? (live ? (snapshot.cleaningEstimate ?? undefined) : undefined);
  const estimated = percent !== undefined && reported === undefined;
  const activity = live ? (task?.activity ?? undefined) : undefined;
  const staged = stage !== undefined && stages !== undefined && stages > 1;
  const pair: FloorActivity[] | undefined = program === 'sweepThenMop' && stages === 2 ? ['sweep', 'mop'] : undefined;
  const names = pair ?? (run ? undefined : task?.stageActivities);
  const note =
    !online || !runKnown
      ? 'cleaningProgressUnavailable'
      : done || !running
        ? 'cleaningNextStage'
        : !job
          ? undefined
          : (phaseNote(snapshot) ??
            (staged && percent === 100
              ? 'cleaningStageEnding'
              : percent === undefined
                ? 'cleaningPercentPending'
                : estimated
                  ? 'cleaningPercentEstimated'
                  : undefined));
  return {
    title: program ? titles[program] : 'cleaningProgramUnknown',
    tone:
      online && snapshot.phase === 'error'
        ? 'alert'
        : online && (snapshot.phase === 'paused' || shared?.controlPaused)
          ? 'paused'
          : 'active',
    note,
    stage,
    stages,
    percent,
    estimated,
    activity: done ? undefined : activity,
    overall: staged && percent !== undefined ? Math.floor(((stage - 1) * 100 + percent) / stages) : undefined,
    steps: staged
      ? Array.from({ length: stages }, (_, index): Step => {
          const name = names?.[index];
          return {
            state:
              index < stage - 1 || (done && index === stage - 1) ? 'done' : index === stage - 1 ? 'current' : 'next',
            ...(name && { activity: name }),
          };
        })
      : [],
  };
}
