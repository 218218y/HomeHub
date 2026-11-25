import { useEffect, useState } from 'react';
import { Camera } from 'lucide-react';
import type { CameraDiagnostic } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';
import { read } from './api';
import { Modal } from './Modal';

const providers = { alibaba: 'Alibaba', tencent: 'Tencent', agora: 'Agora' };

export function CameraDiagnostics({ t }: { t: (key: TextKey) => string }) {
  const [open, setOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<CameraDiagnostic | null>();
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    read<CameraDiagnostic>('/diagnostics/camera', 'GET', undefined, undefined, controller.signal)
      .then(report => { if (!controller.signal.aborted) setResult(report); })
      .catch(() => { if (!controller.signal.aborted) setResult(null); });
    return () => controller.abort();
  }, [open, attempt]);

  return <>
    <button type="button" className="secondary-button" onClick={() => { setResult(undefined); setOpen(true); }}>
      <Camera size={15}/>{t('cameraDiagnostics')}
    </button>
    {open && <Modal title={t('cameraDiagnostics')} closeLabel={t('close')} close={() => setOpen(false)}>
      {result === undefined ? <p role="status">{t('cameraChecking')}</p> : result === null ? <>
        <p role="alert">{t('cameraCheckFailed')}</p>
        <button className="secondary-button" onClick={() => { setResult(undefined); setAttempt(value => value + 1); }}>{t('retry')}</button>
      </> : <div className="camera-diagnostics">
        <dl>
          <dt>{t('model')}</dt><dd dir="auto">{result.model || '—'}</dd>
          <dt>{t('version')}</dt><dd dir="auto">{result.firmware || '—'}</dd>
          <dt>{t('cameraProvider')}</dt><dd>{result.provider ? providers[result.provider] : t('cameraProviderUnknown')}</dd>
          {result.candidateProvider && <><dt>{t('cameraCandidate')}</dt><dd>{providers[result.candidateProvider]}</dd></>}
        </dl>
        <p>{t('cameraProbeOnly')}</p>
      </div>}
    </Modal>}
  </>;
}
