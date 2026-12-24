import { useEffect, useState } from 'react';

/** The time against which the age of a report is judged. */
export function useClock() {
  const [clock, setClock] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setClock(Date.now()), 5000);
    return () => window.clearInterval(timer);
  }, []);
  return clock;
}
