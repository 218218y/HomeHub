import { useEffect, useSyncExternalStore } from 'react';
import { pageRole, recheckPageRole, subscribePageRole } from './device-client';

// Re-renders the caller when the account loses control, and checks for that when
// the page comes back to the front and once a minute while it stays there.
export function usePageRole() {
  useEffect(() => {
    const check = () => {
      if (document.visibilityState === 'visible') void recheckPageRole();
    };
    const timer = window.setInterval(check, 60_000);
    document.addEventListener('visibilitychange', check);
    window.addEventListener('pageshow', check);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('pageshow', check);
    };
  }, []);
  return useSyncExternalStore(subscribePageRole, pageRole);
}
