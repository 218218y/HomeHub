import { useRef, useState, type RefObject } from 'react';
import { api, decodeResult, decodeResults, status, unreported, type Action, type Group, type Result } from './api';
import { refusedRequest, viewOnlyNotice, viewOnlyPage } from '../../../shared/ui/react/device-client';
import { updateCommandWarning } from './command-feedback';

const unknownCommand = 'לא התקבלה תשובה תקינה, ולכן לא ידוע אם הפקודה הגיעה למזגן. בדקו את מצבו לפני שליחה נוספת.';

export type Report = { rows: Result[]; actions: Record<string, Action>; group?: Group };

/** Commands to the air conditioners: which are on their way, and what is known of each one that ended. */
export function useCommands({
  connectedNow,
  refresh,
  fail,
  setMessage,
  setFailure,
}: {
  connectedNow: RefObject<boolean>;
  refresh: () => Promise<boolean>;
  fail: (error: unknown) => void;
  setMessage: (text: string) => void;
  setFailure: (text: string) => void;
}) {
  const [pending, setPending] = useState<string[]>([]);
  const [commandWarnings, setCommandWarnings] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [report, setReport] = useState<Report | null>(null);
  const pendingIds = useRef(new Set<string>());
  const command = (id: string, action: Action) => send(id, 'state', action);
  const setTimer = (id: string, minutes: number) => send(id, 'timer', { minutes });
  async function send(id: string, subject: 'state' | 'timer', body: Record<string, number>) {
    if (pendingIds.current.has(id)) return;
    pendingIds.current.add(id);
    setPending([...pendingIds.current]);
    setMessage('');
    // Keep an unresolved command warning while a new command is in flight.
    // A verified result can resolve only the warning belonging to this device.
    try {
      const result = await api(`/devices/${id}/${subject}`, decodeResult(id), 'PATCH', body);
      if (result.status === 'verified') {
        setCommandWarnings(previous => updateCommandWarning(previous, id));
        setMessage(status.verified);
      } else {
        setCommandWarnings(previous => updateCommandWarning(previous, id, status[result.status] || 'הפקודה לא הושלמה'));
      }
      // Another temperature step needs the setpoint from readback, even if the socket update is delayed.
      if (body.temperature !== undefined) await refresh().catch(fail);
    } catch (error) {
      const warning = refusedRequest(error) ? (error as Error).message : unknownCommand;
      setCommandWarnings(previous => updateCommandWarning(previous, id, warning));
      if (!refusedRequest(error)) void refresh().catch(() => undefined);
    } finally {
      pendingIds.current.delete(id);
      setPending([...pendingIds.current]);
    }
  }
  async function execute(actions: Record<string, Action>, group?: Group, only?: string[]) {
    const requested = only || Object.keys(actions);
    // A confirmation or a report can stay open while the connection drops.
    if (!connectedNow.current) {
      setFailure('אין כרגע חיבור לשירות, ולכן הפעולה לא נשלחה.');
      return;
    }
    if (viewOnlyPage()) {
      setFailure(viewOnlyNotice());
      return;
    }
    if (!requested.length || requested.some(id => pendingIds.current.has(id))) return;
    requested.forEach(id => pendingIds.current.add(id));
    setPending([...pendingIds.current]);
    try {
      let rows: Result[];
      try {
        rows = group
          ? await api(
              `/groups/${group.id}/execute` + (group.revision ? `?revision=${encodeURIComponent(group.revision)}` : ''),
              decodeResults(requested),
              'POST',
              only,
            )
          : await api('/power', decodeResults(requested), 'POST', {
              name: 'פעולה קבוצתית',
              actions: Object.fromEntries(requested.map(id => [id, actions[id]])),
            });
      } catch (error) {
        if (refusedRequest(error)) {
          fail(error);
          return;
        }
        rows = requested.map(unreported);
        void refresh().catch(() => undefined);
      }
      setReport(previous => ({
        rows: only && previous ? previous.rows.map(row => rows.find(r => r.device === row.device) || row) : rows,
        actions,
        group,
      }));
    } finally {
      requested.forEach(id => pendingIds.current.delete(id));
      setPending([...pendingIds.current]);
    }
  }
  function dismissWarning(id: string, warning: string) {
    setCommandWarnings(previous => (previous.get(id) === warning ? updateCommandWarning(previous, id) : previous));
  }
  return {
    pending,
    commandWarnings,
    dismissWarning,
    report,
    closeReport: () => setReport(null),
    command,
    setTimer,
    execute,
  };
}
