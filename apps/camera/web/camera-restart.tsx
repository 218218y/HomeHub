// The restart of the camera, at the head of its settings.
import { useState } from 'react';
import { Icon } from '../../../shared/ui/react/Icon.tsx';
import { ActionConfirm } from './action-confirm.tsx';

type Props = { name: string; disabled: boolean; restart: () => void };

export function CameraRestart({ name, disabled, restart }: Props) {
  const [asking, ask] = useState(false);
  return (
    <section className="camera-restart" aria-label="הפעלה מחדש">
      <button type="button" className="button primary" disabled={disabled || asking} onClick={() => ask(true)}>
        <Icon name="refresh" />
        הפעלה מחדש של המצלמה
      </button>
      {asking && (
        <ActionConfirm
          title="הפעלה מחדש של המצלמה"
          name={name}
          warning="הצפייה וההקלטה ייקטעו זמנית עד שהמצלמה תחזור לרשת. ההקלטות שבכרטיס וההגדרות נשמרות."
          agree="אישור הפעלה מחדש"
          disabled={disabled}
          cancel={() => ask(false)}
          confirm={() => {
            ask(false);
            restart();
          }}
        />
      )}
    </section>
  );
}
