// Quantities as they are said in the house. No browser globals.
import { lengthText } from '../../../shared/ui/react/length-text.ts';

const watts = new Intl.NumberFormat('en-US');
export const wattsText = (value: number) => watts.format(value) + ' W';

/** The length of a run that the device counted. */
export const ranText = (seconds: number) => (seconds < 60 ? seconds + ' שנ׳' : lengthText(Math.round(seconds / 60)));

/** What is left of a timer that the device reports as hours, minutes and seconds, or nothing. */
export function remainingText(clock: string | null) {
  const [hours = 0, minutes = 0, seconds = 0] = (clock ?? '').split(':').map(Number);
  const left = Math.ceil(hours * 60 + minutes + seconds / 60);
  return left > 0 ? lengthText(left) : undefined;
}
