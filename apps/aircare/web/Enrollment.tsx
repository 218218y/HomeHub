import { DeviceDialog, useOperation } from '../../../shared/ui/react/device-ui.tsx';
import { api, single, type Device } from './contracts.ts';

export function Enrollment({
  existing,
  close,
  saved,
}: {
  existing?: Device;
  close: () => void;
  saved: (id: string) => void;
}) {
  const operation = useOperation();
  return (
    <DeviceDialog
      title={existing ? 'עדכון חיבור המטהר' : 'הוספת מטהר אוויר'}
      close={() => {
        if (!operation.busy) close();
      }}
    >
      <p className="muted">השתמשו בכתובת שהנתב מציג ובאסימון של המטהר מחשבון Xiaomi Home.</p>
      <form
        onSubmit={event => {
          event.preventDefault();
          const form = event.currentTarget;
          const fields = new FormData(form);
          const body = Object.fromEntries(fields);
          const secret = form.elements.namedItem('token');
          if (secret instanceof HTMLInputElement) secret.value = '';
          void operation.perform(async () => {
            const device = await api(
              '/devices' + (existing ? '/' + existing.id : ''),
              single,
              existing ? 'PATCH' : 'POST',
              body,
            );
            saved(device.id);
          });
        }}
      >
        <label>
          שם המטהר
          <input name="name" required maxLength={64} defaultValue={existing?.name} autoFocus />
        </label>
        <label>
          חדר
          <input name="room" maxLength={64} defaultValue={existing?.room} />
        </label>
        <label>
          כתובת IPv4
          <input
            name="ip"
            required
            dir="ltr"
            inputMode="decimal"
            maxLength={15}
            defaultValue={existing?.ip}
            placeholder="192.168.1.25"
          />
        </label>
        <label>
          אסימון miIO
          <input
            name="token"
            type="password"
            required
            autoComplete="off"
            dir="ltr"
            minLength={32}
            maxLength={32}
            pattern="[A-Fa-f0-9]{32}"
          />
        </label>
        {operation.notice && <p role="alert">{operation.notice}</p>}
        <button className="primary" disabled={operation.busy}>
          {operation.busy ? 'בודק את החיבור…' : 'אימות ושמירה'}
        </button>
      </form>
    </DeviceDialog>
  );
}
