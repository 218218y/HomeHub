import { FloatingNotice, NoticeStack } from '../../../../../../shared/ui/react/FloatingNotice';
import type { TextKey } from '../../../../packages/i18n';
import type { Dashboard } from '../robot/useDashboard';
import { runNotice } from './RunBanners';

// Progress and confirmations leave by themselves: the page keeps showing the live state of a run
// or a temporary zone in its own place. Every other notice is a fault and waits to be acknowledged.
const routineNotices: Partial<Record<TextKey, 'success' | 'info' | 'pending'>> = {
  verified: 'success',
  mapRefreshConfirmed: 'success',
  editSaved: 'success',
  nativeStartObserved: 'success',
  coordinatedControlConfirmed: 'success',
  accepted: 'info',
  submitted: 'info',
  coordinatedQueued: 'info',
  localExecutionQueued: 'info',
  editAccepted: 'info',
  mapHoldApplying: 'info',
  mapHoldRemoving: 'info',
  coordinatedControlAccepted: 'info',
  coordinatedStopAccepted: 'info',
  // Replaced by the answer to the stop itself, which always arrives.
  stopRequested: 'pending',
  dryingStopping: 'pending',
};
// The command journal can tell more about these.
const journalNotices: readonly TextKey[] = [
  'accepted',
  'submitted',
  'unknownReceipt',
  'stopUnconfirmed',
  'partial',
  'settingsChanged',
  'scheduleBlocked',
];

export function Notices({ dashboard, openJournal }: { dashboard: Dashboard; openJournal: () => void }) {
  const { t, demo } = dashboard;
  const { notice, setNotice } = dashboard.robotView;
  return (
    <NoticeStack className="dreame-notices">
      <FloatingNotice
        message={notice && !runNotice(dashboard) ? t(notice) : undefined}
        kind={(notice && routineNotices[notice]) || 'warning'}
        ackLabel={t('acknowledgeNotice')}
        closeLabel={t('close')}
        action={
          !demo && notice && journalNotices.includes(notice)
            ? { label: t('commandJournal'), run: openJournal }
            : undefined
        }
        onDismiss={() => setNotice(undefined)}
      />
    </NoticeStack>
  );
}
