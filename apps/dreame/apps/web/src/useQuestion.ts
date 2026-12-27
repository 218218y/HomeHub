import { useConfirmation } from '../../../../../shared/ui/react/useConfirmation.tsx';
import type { TextKey } from '../../../packages/i18n';

/** The question that every HomeHub page asks before an action, in the language of this page. */
export function useQuestion(t: (key: TextKey) => string) {
  return useConfirmation({ title: t('questionTitle'), confirm: t('questionConfirm'), cancel: t('cancelEdit') });
}
