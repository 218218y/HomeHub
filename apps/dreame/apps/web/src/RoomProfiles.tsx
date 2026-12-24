import { decodeProfiles } from '../../../packages/api-contracts/decode';
import { useEffect, useState } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import type { Receipt, MapData, MapEdit, RoomProfilesReport } from '../../../packages/api-contracts';
import type { TextKey } from '../../../packages/i18n';
import { read } from './api';
import { localizedRoom } from './map/roomNames';
import { Modal } from './Modal';

const suctionKeys = ['quiet', 'standard', 'strong', 'turbo'] as const satisfies readonly TextKey[];
const routeKeys = ['standard', 'intensive', 'slow', 'quick'] as const;

export function RoomProfiles({
  map,
  device,
  disabled,
  selected,
  save,
  t,
}: {
  map: MapData;
  device: string;
  disabled: boolean;
  selected: number[];
  save: (edit: MapEdit) => Promise<Receipt | undefined>;
  t: (key: TextKey) => string;
}) {
  const [open, setOpen] = useState(false);
  const [report, setReport] = useState<RoomProfilesReport | null>();
  const [roomId, setRoomId] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [copy, setCopy] = useState<{ roomId: number; sourceId: number; id: number }>();
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ deviceId: device, revision: map.revision ?? '' });
    read(
      `/maps/${encodeURIComponent(map.id)}/profiles?${query}`,
      decodeProfiles,
      'GET',
      undefined,
      undefined,
      controller.signal,
    )
      .then(data => {
        if (controller.signal.aborted) return;
        setReport(data);
        setRoomId(current =>
          data.profiles.some(item => item.roomId === current)
            ? current
            : (data.profiles.find(item => selected.includes(item.roomId))?.roomId ?? data.profiles[0]?.roomId ?? 0),
        );
      })
      .catch(() => {
        if (!controller.signal.aborted) setReport(null);
      });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- The selection only chooses the first room to show; changing it must not read again.
  }, [open, attempt, device, map.id, map.revision]);

  const profile = report?.profiles.find(item => item.roomId === roomId);
  const source = copy?.roomId === roomId ? report?.profiles.find(item => item.roomId === copy.sourceId) : undefined;
  const values = source ?? profile;
  const reload = () => {
    setCopy(undefined);
    setSaveFailed(false);
    setReport(undefined);
    setAttempt(value => value + 1);
  };
  return (
    <>
      <button
        type="button"
        className="secondary-button room-profile-button"
        disabled={disabled}
        onClick={() => {
          reload();
          setOpen(true);
        }}
      >
        <SlidersHorizontal size={16} />
        {t('roomProfiles')}
      </button>
      {open && (
        <Modal
          title={t('roomProfiles')}
          closeLabel={t('close')}
          close={() => {
            if (!saving) setOpen(false);
          }}
        >
          {report === undefined ? (
            <p role="status">{t('roomProfilesLoading')}</p>
          ) : report === null ? (
            <>
              <p role="alert">{t('roomProfilesFailed')}</p>
              <button type="button" className="secondary-button" onClick={reload}>
                {t('retry')}
              </button>
            </>
          ) : !report.profileRevision || !profile ? (
            <p role="status">{t('roomProfilesUnavailable')}</p>
          ) : (
            <>
              <label>
                {t('pickRoom')}
                <select
                  value={roomId}
                  disabled={saving}
                  onChange={event => {
                    setCopy(undefined);
                    setSaveFailed(false);
                    setRoomId(Number(event.target.value));
                  }}
                >
                  {report.profiles.map(item => {
                    const room = map.rooms.find(room => room.id === item.roomId);
                    return (
                      <option key={item.roomId} value={item.roomId}>
                        {room ? localizedRoom(room, false, t) : item.roomId}
                      </option>
                    );
                  })}
                </select>
              </label>
              {report.profiles.length > 1 && (
                <label>
                  {t('copyProfile')}
                  <select
                    value=""
                    disabled={saving}
                    onChange={event => {
                      const sourceId = Number(event.target.value);
                      setCopy(previous => ({ roomId, sourceId, id: (previous?.id ?? 0) + 1 }));
                    }}
                  >
                    <option value="" disabled>
                      —
                    </option>
                    {report.profiles
                      .filter(item => item.roomId !== roomId)
                      .map(item => {
                        const room = map.rooms.find(room => room.id === item.roomId);
                        return (
                          <option key={item.roomId} value={item.roomId}>
                            {room ? localizedRoom(room, false, t) : item.roomId}
                          </option>
                        );
                      })}
                  </select>
                </label>
              )}
              <form
                key={`${profile.roomId}:${report.profileRevision}:${copy?.id ?? 0}`}
                onSubmit={async event => {
                  event.preventDefault();
                  if (disabled || saving) return;
                  const fields = new FormData(event.currentTarget);
                  const route = fields.get('route');
                  setSaving(true);
                  setSaveFailed(false);
                  try {
                    if (
                      (
                        await save({
                          kind: 'roomProfile',
                          roomId,
                          profileRevision: report.profileRevision!,
                          values: {
                            suction: Number(fields.get('suction')),
                            water: Number(fields.get('water')),
                            passes: Number(fields.get('passes')),
                            ...(route ? { route: Number(route) } : {}),
                          },
                        })
                      )?.status === 'verified'
                    )
                      reload();
                    else setSaveFailed(true);
                  } finally {
                    setSaving(false);
                  }
                }}
              >
                <p>{t('roomProfilesSavedOnRobot')}</p>
                <label>
                  {t('suction')}
                  <select name="suction" defaultValue={values?.suction} disabled={saving}>
                    {suctionKeys.map((key, index) => (
                      <option value={index} key={key}>
                        {t(key)}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {t(report.waterMax === 32 ? 'wetness' : 'water')}
                  {report.waterMax === 32 ? (
                    <input
                      name="water"
                      type="number"
                      min={report.waterMin}
                      max={report.waterMax}
                      step="1"
                      defaultValue={values?.water}
                      disabled={saving}
                      required
                    />
                  ) : (
                    <select name="water" defaultValue={values?.water} disabled={saving}>
                      {(['low', 'medium', 'high'] as const).map((key, index) => (
                        <option value={index + 2} key={key}>
                          {t(key)}
                        </option>
                      ))}
                    </select>
                  )}
                </label>
                <label>
                  {t('passes')}
                  <select name="passes" defaultValue={values?.passes} disabled={saving}>
                    {[1, 2, 3].map(value => (
                      <option value={value} key={value}>
                        {value}
                      </option>
                    ))}
                  </select>
                </label>
                {profile.routes.length > 0 && (
                  <label>
                    {t('route')}
                    <select
                      name="route"
                      defaultValue={
                        source?.route != null && profile.routes.includes(source.route) ? source.route : profile.route
                      }
                      disabled={saving}
                    >
                      {profile.routes.map(value => (
                        <option value={value} key={value}>
                          {t(routeKeys[value - 1] ?? 'unknown')}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {saveFailed && (
                  <p className="dialog-error" role="alert">
                    {t('roomProfilesFailed')}
                  </p>
                )}
                {saveFailed && (
                  <button type="button" className="secondary-button" onClick={reload}>
                    {t('retry')}
                  </button>
                )}
                <button className="primary-button" disabled={disabled || saving}>
                  {t('saveEdit')}
                </button>
              </form>
            </>
          )}
        </Modal>
      )}
    </>
  );
}
