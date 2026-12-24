import { useRef } from 'react';
import type { useOperation } from '../../../shared/ui/react/device-ui.tsx';
import { api, result, status, type Action, type Result } from './contracts.ts';

type LivePreview = { closed: boolean; token?: string; restoring?: Promise<Result> };
const fieldNames: Record<string, string> = {
  main_power: 'הפעלה ראשית',
  main_night: 'מצב לילה',
  main_brightness: 'בהירות ראשית',
  main_kelvin: 'גוון ראשי',
  ambient_power: 'הפעלת הילה',
  ambient_brightness: 'בהירות הילה',
  ambient_kelvin: 'גוון הילה',
  ambient_rgb: 'צבע הילה',
  ambient_hue: 'גוון הילה',
  ambient_saturation: 'רוויה',
};
/** What is known of a command that ended, with the settings that were not confirmed. */
export const describe = (reply: { status: string; unverified_fields?: string[] }) =>
  (status[reply.status] ?? reply.status) +
  (reply.unverified_fields?.length
    ? ' · לא אומתו ' + reply.unverified_fields.map(key => fieldNames[key] ?? key).join(', ')
    : '');
const restored = (reply: Result) => (reply.status === 'verified' ? 'מצב התאורה הקודם שוחזר' : describe(reply));

/** Shows a profile on the lamp for a minute, and brings back the light that was there before. */
export function usePreview(operation: ReturnType<typeof useOperation>) {
  const preview = useRef<LivePreview | undefined>(undefined);
  function endPreview(demo: LivePreview | undefined) {
    if (!demo) return;
    demo.closed = true;
    if (!demo.token) return;
    return (demo.restoring ??= api('/preview/' + encodeURIComponent(demo.token), result, 'DELETE')
      .then(reply => {
        delete demo.token;
        return reply;
      })
      .catch(error => {
        delete demo.restoring;
        throw error;
      }));
  }
  function stopPreview() {
    const demo = preview.current;
    void endPreview(demo)
      ?.then(reply => {
        if (preview.current === demo) operation.setNotice(restored(reply), reply.status !== 'verified');
      })
      .catch(error => {
        if (preview.current === demo)
          operation.setNotice(error instanceof Error ? error.message : 'שחזור התאורה לא אומת', true);
      });
  }
  function startPreview(action: Action) {
    void operation.perform(
      async () => {
        const previous = preview.current;
        const demo: LivePreview = { closed: false };
        preview.current = demo;
        try {
          await endPreview(previous);
        } catch (error) {
          preview.current = previous;
          throw error;
        }
        if (demo.closed) return { message: '', important: false };

        const reply = await api('/preview', result, 'POST', action);
        if (reply.token) demo.token = reply.token;
        if (demo.closed) {
          const canceled = await endPreview(demo);
          return {
            message: canceled ? restored(canceled) : '',
            important: Boolean(canceled && canceled.status !== 'verified'),
          };
        }
        return { message: reply.token ? 'התצוגה החיה פעילה לדקה' : describe(reply), important: !reply.token };
      },
      reply => reply.message,
      reply => reply.important,
    );
  }
  /** Before a change that is kept: the earlier light is back first. */
  const settlePreview = () => endPreview(preview.current);
  return { startPreview, stopPreview, settlePreview };
}
