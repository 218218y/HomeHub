import type { TextKey } from '../../../../packages/i18n';
import type { Dashboard } from '../robot/useDashboard';
import type { Confirmation } from '../robot/useWork';
import { WorkConfirmation } from '../WorkConfirmation';

type Question = { title: TextKey; description: TextKey; confirm: TextKey };

const questions = {
  scope: { title: 'changeScopeTitle', description: 'changeScopeHelp', confirm: 'confirmScopeChange' },
  drying: { title: 'stopDryingTitle', description: 'stopDryingStartHelp', confirm: 'stopDryingStart' },
  replace: { title: 'replaceWorkTitle', description: 'replaceWorkHelp', confirm: 'confirmReplace' },
  cancel: { title: 'cancelWorkTitle', description: 'cancelWorkHelp', confirm: 'cancelWork' },
} as const satisfies Record<string, Question>;

function questionOf(asked: Confirmation) {
  if (asked.kind !== 'command') return questions[asked.kind];
  return asked.interrupt ? questions.replace : questions.cancel;
}

export function ConfirmationDialog({ dashboard }: { dashboard: Dashboard }) {
  const { t, work } = dashboard;
  const { confirmation } = work;
  if (!confirmation) return null;
  const question = questionOf(confirmation);
  return (
    <WorkConfirmation
      title={t(question.title)}
      description={t(question.description)}
      target={confirmation.kind === 'scope' ? t(confirmation.value) : undefined}
      targetLabel={t('newScope')}
      keepLabel={t(confirmation.kind === 'drying' ? 'keepDrying' : 'keepWork')}
      keepHint={t('keepWorkHint')}
      closeLabel={t('close')}
      confirmLabel={t(question.confirm)}
      disabled={!work.confirmationAllowed}
      close={work.closeConfirmation}
      confirm={() => void work.confirmWork()}
    />
  );
}
