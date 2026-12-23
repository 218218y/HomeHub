import { useEffect, useState } from 'react';
import { Camera, RefreshCw } from 'lucide-react';
import type { ObstaclePhoto } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';
import { Modal } from './Modal';
import { prefix } from './api';

export function ObstaclePhotos({
  online,
  load,
  scopedPath,
  t,
}: {
  online: boolean;
  load: (signal: AbortSignal) => Promise<ObstaclePhoto[]>;
  t: (key: TextKey) => string;
  scopedPath: (path: string) => string;
}) {
  const imageUrl = (id: string) => prefix + scopedPath(`/obstacles/${encodeURIComponent(id)}/photo`);
  const [photos, setPhotos] = useState<ObstaclePhoto[]>();
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const [selected, setSelected] = useState<ObstaclePhoto>();
  const [imageFailed, setImageFailed] = useState(false);
  useEffect(() => {
    if (!online) return;
    const abort = new AbortController();
    setPhotos(undefined);
    setFailed(false);
    load(abort.signal)
      .then(value => {
        if (!abort.signal.aborted) setPhotos(value);
      })
      .catch(() => {
        if (!abort.signal.aborted) setFailed(true);
      });
    return () => abort.abort();
  }, [online, load, attempt]);
  const caption = (photo: ObstaclePhoto) => t(photo.pet ? 'petPhoto' : 'obstaclePhoto');
  return (
    <section className="panel detail photo-panel" aria-label={t('photosTitle')}>
      <div className="feature-toolbar">
        <h2>{t('photosTitle')}</h2>
        <button type="button" className="secondary-button" disabled={!online} onClick={() => setAttempt(n => n + 1)}>
          <RefreshCw size={15} />
          {t('refreshList')}
        </button>
      </div>
      {!online || failed ? (
        <p role="status">{t('photosError')}</p>
      ) : !photos ? (
        <p role="status">{t('loading')}</p>
      ) : !photos.length ? (
        <p>{t('photosEmpty')}</p>
      ) : (
        <div className="photo-grid">
          {photos.map((photo, index) => (
            <button
              type="button"
              key={photo.id}
              aria-label={`${caption(photo)} ${index + 1}`}
              onClick={() => {
                setImageFailed(false);
                setSelected(photo);
              }}
            >
              <span className="photo-preview">
                <Camera size={24} aria-hidden="true" />
                <img
                  loading="lazy"
                  src={imageUrl(photo.id)}
                  alt=""
                  onError={e => {
                    e.currentTarget.hidden = true;
                  }}
                />
              </span>
              <span>{caption(photo)}</span>
            </button>
          ))}
        </div>
      )}
      {selected && online && (
        <Modal title={caption(selected)} closeLabel={t('close')} close={() => setSelected(undefined)}>
          {imageFailed ? (
            <p role="status">{t('photoError')}</p>
          ) : (
            <img
              className="photo-large"
              src={imageUrl(selected.id)}
              alt={caption(selected)}
              onError={() => setImageFailed(true)}
            />
          )}
        </Modal>
      )}
    </section>
  );
}
