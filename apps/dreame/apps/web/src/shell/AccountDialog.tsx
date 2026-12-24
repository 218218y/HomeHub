import type { TextKey } from '../../../../packages/i18n';
import { Modal } from '../Modal';
import type { Dashboard } from '../robot/useDashboard';
import { RobotMark } from './RobotMark';

const regions = [
  ['us', 'regionAmericas'],
  ['eu', 'regionEurope'],
  ['sg', 'regionAsiaPacific'],
  ['cn', 'regionChina'],
  ['ru', 'regionRussia'],
  ['kr', 'regionKorea'],
  ['by', 'regionBelarus'],
] as const satisfies readonly (readonly [string, TextKey])[];

/** Signing in to the vacuum's account, or choosing between its robots. */
export function AccountDialog({ dashboard }: { dashboard: Dashboard }) {
  const { t, account, session } = dashboard;
  const signIn = !session.devices.length || account.needsLogin;
  if (!account.open) return null;
  return (
    <Modal
      title={t(signIn ? 'signInTitle' : 'selectDevice')}
      closeLabel={t('close')}
      close={() => {
        if (!account.busy) account.close();
      }}
    >
      {signIn ? <SignIn dashboard={dashboard} /> : <ChooseRobot dashboard={dashboard} />}
    </Modal>
  );
}

function Failure({ text }: { text?: string }) {
  if (!text) return null;
  return (
    <p className="dialog-error" role="alert">
      {text}
    </p>
  );
}

function SignIn({ dashboard }: { dashboard: Dashboard }) {
  const { t, account, changeMode } = dashboard;
  return (
    <form onSubmit={event => void account.login(event)}>
      <p>{t('signInInfo')}</p>
      <Failure text={account.vaultMessage && t(account.vaultMessage)} />
      <label>
        {t('email')}
        <input type="email" name="email" dir="ltr" required autoComplete="username" maxLength={254} />
      </label>
      <label>
        {t('password')}
        <input type="password" name="password" dir="ltr" required autoComplete="current-password" maxLength={256} />
      </label>
      <label>
        {t('region')}
        <select name="region">
          <option value="">{t('auto')}</option>
          {regions.map(([code, label]) => (
            <option value={code} key={code}>
              {t(label)}
            </option>
          ))}
        </select>
      </label>
      <Failure text={account.error && t(account.error)} />
      <button className="primary-button" disabled={account.busy}>
        {t(account.busy ? 'connecting' : 'signIn')}
      </button>
      <button
        type="button"
        className="text-button"
        disabled={account.busy}
        onClick={() => {
          changeMode(true);
          account.close();
        }}
      >
        {t('demoEnter')}
      </button>
    </form>
  );
}

function ChooseRobot({ dashboard }: { dashboard: Dashboard }) {
  const { t, account, session } = dashboard;
  return (
    <div className="choose-devices">
      {session.devices.map(device => (
        <button
          className="secondary-button"
          key={device.id}
          disabled={account.busy}
          onClick={() => void account.chooseDevice(device.id)}
        >
          <RobotMark />
          <span>
            <b dir="auto">{device.name}</b>
            <small dir="ltr">
              {device.model} · {device.firmware || '—'}
            </small>
          </span>
          <span>{t('choose')}</span>
        </button>
      ))}
      <Failure text={account.error && t(account.error)} />
      <button className="text-button" disabled={account.busy} onClick={() => void account.disconnect()}>
        {t('logout')}
      </button>
    </div>
  );
}
