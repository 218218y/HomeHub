import { useRef, useState } from 'react';
import {
  idleOnlySettings,
  type Command,
  type Receipt,
  type ReceiptRecord,
  type Snapshot,
} from '../../../../packages/api-contracts';
import { decodeReceipt } from '../../../../packages/api-contracts/decode';
import { wireCommand } from '../../../../packages/api-contracts/wire';
import type { TextKey } from '../../../../packages/i18n';
import { serviceNow } from '../../../../../../shared/ui/react/service-clock.ts';
import { ApiError, isReceipt, read, readReceipt, runtimePath } from '../api';
import { isStop, receiptNotice, refusalNotice, unsettledNotice } from './commandNotice';
import type { RobotAccess, RobotState } from './robotState';
import type { RobotView } from './useRobotView';

/** A caller that keeps its own record of the request, and must learn that nothing was sent. */
export type HeldRequest = { request: string; refused: (reason?: TextKey) => void };
type Flight = { pending: boolean; stopping: boolean };

/** The commands on their way, separately for every robot the page has shown. */
export function useFlights(view: string) {
  const flights = useRef(new Map<string, Flight>());
  const [, refresh] = useState(0);
  const { pending = false, stopping = false } = flights.current.get(view) ?? {};
  return {
    pending,
    stopping,
    current: (): Flight => flights.current.get(view) ?? { pending: false, stopping: false },
    begin(flight: Flight, action: keyof Flight) {
      flight[action] = true;
      flights.current.set(view, flight);
      refresh(value => value + 1);
    },
    end(flight: Flight, action: keyof Flight) {
      flight[action] = false;
      if (!flight.pending && !flight.stopping) flights.current.delete(view);
      refresh(value => value + 1);
    },
  };
}

export type Flights = ReturnType<typeof useFlights>;

type Input = {
  snapshot: Snapshot;
  csrf: string;
  robot: RobotState;
  access: RobotAccess;
  robotView: RobotView;
  flights: Flights;
  refreshSession: () => void;
  /** The demonstration carries a command out by itself. */
  demo?: (data: Command, interrupt: boolean) => void;
};

/** A stop of a shared run names that run, so it can never end a different one. */
export function bindStop(data: Command, { sharedRun, mapHold }: RobotState): Command {
  return data.kind === 'stop' && sharedRun && !mapHold ? { kind: 'coordinatedStop', run: sharedRun.id } : data;
}

function mayStart(data: Command, interrupt: boolean, robot: RobotState, access: RobotAccess) {
  if (isStop(data) || data.kind === 'removeMapHold') return access.canStop;
  const runControl =
    robot.busyRunPausable &&
    !interrupt &&
    (data.kind === 'pause' ||
      data.kind === 'resume' ||
      data.kind === 'coordinatedPause' ||
      data.kind === 'coordinatedResume');
  const besideRun =
    !interrupt && (data.kind === 'stopDry' || (data.kind === 'setting' && !idleOnlySettings.has(data.setting.kind)));
  return access.canControl && (!robot.exclusionBusy || runControl || besideRun);
}

/** Sends one command, settles what happened to it, and tells the person. Never sends it twice. */
export function useCommand(input: Input) {
  const { snapshot, csrf, robot, access, robotView, flights, refreshSession, demo } = input;
  const { setNotice, beginNotice } = robotView;
  const deviceId = snapshot.device?.id;

  return async function command(
    request: Command,
    interrupt = false,
    held?: HeldRequest,
    expectedHold?: string,
  ): Promise<Receipt | undefined> {
    const data = bindStop(request, robot);
    const stop = isStop(data);
    const flight = flights.current();
    if (!mayStart(data, interrupt, robot, access) || flight.stopping || (flight.pending && !stop)) return;
    setNotice(stop ? 'stopRequested' : undefined);
    const id = held?.request ?? crypto.randomUUID();
    if (demo) {
      demo(data, interrupt);
      if (stop) setNotice('verified');
      return { id, status: 'verified' };
    }
    if (!deviceId) return;
    const action = stop ? 'stopping' : 'pending';
    flights.begin(flight, action);
    const isNewest = beginNotice();
    const tell = (message: TextKey) => {
      if (isNewest()) setNotice(message);
    };
    const show = (receipt: Receipt) => {
      if (receipt.status === 'runChanged') refreshSession();
      tell(
        receiptNotice(data, receipt.status, {
          mapHold: Boolean(robot.mapHold),
          localExecution: Boolean(snapshot.localExecution),
        }),
      );
      return receipt;
    };
    try {
      const receipt = await read(
        runtimePath('/commands', snapshot),
        decodeReceipt,
        'POST',
        {
          id,
          deviceId,
          issuedAt: serviceNow(),
          command: wireCommand(data, id),
          ...(interrupt ? { interrupt } : {}),
          ...(expectedHold ? { expectedHold } : {}),
        },
        csrf,
      );
      if (!isReceipt(receipt, id)) throw new Error('invalid command receipt');
      return show(receipt);
    } catch (error) {
      const outcome = await settle(error, id, snapshot);
      if (outcome.receipt) return show(outcome.receipt);
      if (outcome.notSent) held?.refused(outcome.refusal?.message as TextKey | undefined);
      tell(outcome.settled ? refusalNotice(data, outcome.settled) : unsettledNotice(data, outcome.prior));
    } finally {
      flights.end(flight, action);
    }
  };
}

export type RunCommand = ReturnType<typeof useCommand>;

// A refusal is not proof that nothing reached the robot: only the answer's own mark, the
// service's reason, or a receipt record that says so can show it. Otherwise the record of
// this command is asked what happened to it. A service that has no record of the id never
// began to send it, because the record is written before any send.
async function settle(error: unknown, id: string, snapshot: Snapshot) {
  const refusal =
    error instanceof ApiError && (error.status < 500 || error.message === 'coordinationUnknown') ? error : undefined;
  const unsentProof = !!refusal && (refusal.notSent || refusal.message === 'coordinationUnknown');
  let prior: ReceiptRecord | undefined;
  let absent = false;
  if (!unsentProof) {
    try {
      prior = await readReceipt(id, AbortSignal.timeout(5000), snapshot);
    } catch (lookup) {
      absent = lookup instanceof ApiError && lookup.status === 404;
    }
  }
  const undispatched = prior?.status === 'notDispatched';
  return {
    receipt: isReceipt(prior, id) ? prior : undefined,
    prior,
    refusal,
    notSent: refusal?.notSent || undispatched,
    // The refusal itself is what happened, and may be shown as the reason.
    settled: refusal && (unsentProof || absent || prior?.status === 'rejected' || undispatched) ? refusal : undefined,
  };
}
