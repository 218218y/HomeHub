import { useEffect, useMemo, useState } from 'react';
import { Camera, RefreshCw } from 'lucide-react';
import type { CameraAlbum as Album, CameraPhoto } from '../../../../packages/api-contracts';
import type { Language, TextKey } from '../../../../packages/i18n';
import { Modal } from '../Modal';
import { dateTimeFormat } from '../robot/timeFormats';
import { cameraLink } from './cameraLink';
import { photoSeries } from './photoSeries';

const megabytes = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1);

/** The photos that were taken with the robot's camera, as the account of the robot keeps them. */
export function CameraAlbum({
  online,
  scopedPath,
  t,
  lang,
}: {
  online: boolean;
  scopedPath: (path: string) => string;
  t: (key: TextKey) => string;
  lang: Language;
}) {
  const link = useMemo(() => cameraLink(scopedPath, ''), [scopedPath]);
  const [album, setAlbum] = useState<Album>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [shown, setShown] = useState<CameraPhoto[]>();
  useEffect(() => {
    if (!online) return;
    const abort = new AbortController();
    setAlbum(undefined);
    setFailed(false);
    link
      .album(abort.signal)
      .then(value => {
        if (!abort.signal.aborted) setAlbum(value);
      })
      .catch(() => {
        if (!abort.signal.aborted) setFailed(true);
      });
    return () => abort.abort();
  }, [online, link, attempt]);
  const series = useMemo(() => photoSeries(album?.photos ?? []), [album]);
  const time = (photo: CameraPhoto) =>
    photo.takenAt ? dateTimeFormat(lang).format(photo.takenAt) : t('photoTimeUnknown');
  return (
    <section className="panel detail photo-panel" aria-label={t('cameraAlbum')}>
      <div className="feature-toolbar">
        <h2>{t('cameraAlbum')}</h2>
        <button type="button" className="secondary-button" disabled={!online} onClick={() => setAttempt(n => n + 1)}>
          <RefreshCw size={15} />
          {t('refreshList')}
        </button>
      </div>
      {!online || failed ? (
        <p role="status">{t('photosError')}</p>
      ) : !album ? (
        <p role="status">{t('loading')}</p>
      ) : !series.length ? (
        <p>{t('cameraAlbumEmpty')}</p>
      ) : (
        <div className="photo-grid">
          {series.map(photos => {
            const [cover] = photos;
            if (!cover) return null;
            return (
              <button type="button" key={cover.id} onClick={() => setShown(photos)}>
                <span className="photo-preview" data-wide>
                  <Camera size={24} aria-hidden="true" />
                  <img
                    loading="lazy"
                    src={link.picture(cover.id)}
                    alt=""
                    onError={event => {
                      event.currentTarget.hidden = true;
                    }}
                  />
                </span>
                <span>{time(cover)}</span>
                {photos.length > 1 && <small>{t('photoSeriesCount').replace('{count}', String(photos.length))}</small>}
              </button>
            );
          })}
        </div>
      )}
      {album?.storage && (
        <p className="photo-storage">
          {t('cameraStorage')
            .replace('{used}', megabytes(album.storage.used))
            .replace('{total}', megabytes(album.storage.total))}
        </p>
      )}
      {shown && online && (
        <PhotoViewer photos={shown} picture={link.picture} t={t} lang={lang} close={() => setShown(undefined)} />
      )}
    </section>
  );
}

function PhotoViewer(props: {
  photos: CameraPhoto[];
  picture: (id: string) => string;
  t: (key: TextKey) => string;
  lang: Language;
  close: () => void;
}) {
  const { photos, picture, t, lang, close } = props;
  // The first photo is the newest, and "next" goes on in time.
  const [index, setIndex] = useState(0);
  const [failed, setFailed] = useState<string>();
  const photo = photos[index];
  if (!photo) return null;
  const go = (next: number) => setIndex(Math.min(photos.length - 1, Math.max(0, next)));
  return (
    <Modal title={t('cameraPhoto')} closeLabel={t('close')} close={close} className="photo-viewer">
      {failed === photo.id ? (
        <p role="status">{t('photoError')}</p>
      ) : (
        <img
          className="photo-large"
          src={picture(photo.id)}
          alt={t('cameraPhoto')}
          onError={() => setFailed(photo.id)}
        />
      )}
      <div className="photo-viewer-bar">
        {photos.length > 1 && (
          <button
            type="button"
            className="secondary-button"
            disabled={index === photos.length - 1}
            onClick={() => go(index + 1)}
          >
            {t('photoPrevious')}
          </button>
        )}
        <span role="status">
          <bdi>{photo.takenAt ? dateTimeFormat(lang, true).format(photo.takenAt) : t('photoTimeUnknown')}</bdi>
          {photos.length > 1 && (
            <>
              {' · '}
              <bdi>{`${photos.length - index}/${photos.length}`}</bdi>
            </>
          )}
        </span>
        {photos.length > 1 && (
          <button type="button" className="secondary-button" disabled={index === 0} onClick={() => go(index - 1)}>
            {t('photoNext')}
          </button>
        )}
      </div>
    </Modal>
  );
}
