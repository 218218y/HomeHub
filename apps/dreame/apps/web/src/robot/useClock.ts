import { useEffect, useState } from 'react';
import { serviceNow } from '../../../../../../shared/ui/react/service-clock.ts';

/** The time against which the age of a report is judged: the clock of the service that dated it. */
export function useClock() {
  const [clock, setClock] = useState(serviceNow);
  useEffect(() => {
    const timer = window.setInterval(() => setClock(serviceNow()), 5000);
    return () => window.clearInterval(timer);
  }, []);
  return clock;
}
