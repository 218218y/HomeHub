import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { TextKey } from '../../../../packages/i18n';

/**
 * The robot (and its runtime) that the page shows, with the one notice that belongs to it.
 * An answer that arrives after a switch must never change another robot's notice or draft.
 */
export function useRobotView(view: string) {
  const [noticeState, setNoticeState] = useState<{ view: string; message: TextKey }>();
  const currentView = useRef(view);
  const sequence = useRef(0);
  const visit = useRef(0);
  useLayoutEffect(() => {
    currentView.current = view;
    visit.current++;
    return () => {
      // eslint-disable-next-line react-hooks/exhaustive-deps -- A counter, not a node: the cleanup must raise its newest value.
      visit.current++;
    };
  }, [view]);
  useEffect(() => {
    setNoticeState(undefined);
    sequence.current++;
  }, [view]);
  const isCurrent = () => currentView.current === view;
  return {
    view,
    notice: noticeState?.view === view ? noticeState.message : undefined,
    setNotice(message?: TextKey) {
      if (isCurrent()) setNoticeState(message ? { view, message } : undefined);
    },
    /** The view these handlers were made for is still on screen. */
    isCurrent,
    /** Differs after every switch, also one that returned to the same robot. */
    visit: useCallback(() => visit.current, []),
    /** Only the newest command may set the notice. */
    beginNotice() {
      const mine = ++sequence.current;
      return () => mine === sequence.current;
    },
  };
}

export type RobotView = ReturnType<typeof useRobotView>;
