import { useRef, useState, type FormEvent } from 'react';
import type { Snapshot } from '../../../../packages/api-contracts';
import {
  decodeBootstrap,
  decodeDevices,
  decodeLogout,
  decodeSnapshot,
} from '../../../../packages/api-contracts/decode';
import type { TextKey } from '../../../../packages/i18n';
import { ApiError, read } from '../api';
import { rememberChosenDevice, type useDreameSession } from '../useDreameSession';

const vaultMessages = {
  unreadable: 'vaultUnreadable',
  invalid: 'vaultInvalid',
  undecryptable: 'vaultUndecryptable',
  cleanupPending: 'vaultCleanupPending',
} as const;

type Input = {
  session: ReturnType<typeof useDreameSession>;
  demo: boolean;
  /** A request about the account is on its way; the robot takes no command meanwhile. */
  busy: boolean;
  setBusy: (busy: boolean) => void;
  /** Opens the dashboard (or the settings) of the real robot or of the demonstration. */
  changeMode: (demo: boolean, page?: 'control' | 'settings') => void;
  setNotice: (message?: TextKey) => void;
  ask: (text: TextKey) => Promise<boolean>;
  /** The saved maps belong to the account that is leaving. */
  forgetMaps: () => void;
};

/** Signing in and out, and choosing the robot. */
export function useAccount(input: Input) {
  const { session, demo, busy, setBusy, changeMode, setNotice } = input;
  const { realState, available, csrf, devices, setDevices, applySession, showDevice, clearDevice } = session;
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<TextKey>();
  const needsLogin = realState.connection === 'reauthRequired';

  function finish(page: 'control' | 'settings' = 'control') {
    changeMode(false, page);
    setOpen(false);
  }
  /** Shows the robot the service already has. Answers the session when it has none. */
  async function resume() {
    const current = await read('/session', decodeBootstrap);
    applySession(current);
    if (current.snapshot.device) finish();
    return current;
  }
  async function openConnection() {
    if (
      demo &&
      !needsLogin &&
      (realState.device || realState.connection === 'connecting' || realState.connection === 'reconnecting')
    ) {
      changeMode(false);
      return;
    }
    setError(undefined);
    setOpen(true);
    if (realState.connection !== 'selectDevice' || devices.length) return;
    setBusy(true);
    try {
      await resume();
    } catch {
      setError('unavailable');
    } finally {
      setBusy(false);
    }
  }
  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (!available || !csrf) {
      setError('unavailable');
      return;
    }
    setError(undefined);
    setBusy(true);
    const data = new FormData(event.currentTarget);
    try {
      const found = await read('/login', decodeDevices, 'POST', Object.fromEntries(data), csrf);
      setDevices(found);
      if (!found.length) setError('noDevices');
    } catch (reason) {
      if (reason instanceof Error && reason.message === 'conflict') {
        try {
          const current = await resume();
          if (!current.snapshot.device && !current.devices.length) setError('loginBusy');
        } catch {
          setError('unavailable');
        }
      } else {
        setError(reason instanceof Error && reason.message === 'unavailable' ? 'unavailable' : 'loginError');
      }
    } finally {
      setBusy(false);
    }
  }
  async function chooseDevice(id: string, fromSettings = false) {
    if (busy || !csrf) return;
    setBusy(true);
    setError(undefined);
    const show = (snapshot: Snapshot) => {
      showDevice(snapshot);
      rememberChosenDevice(id);
      finish(fromSettings ? 'settings' : 'control');
    };
    try {
      const result = await read('/device', decodeSnapshot, 'POST', { id }, csrf);
      if (result.device?.id !== id) throw new Error('invalid robot selection');
      show(result);
    } catch (reason) {
      // Selection may have committed before an HTTP response was lost. Read
      // the actual session instead of resending a possibly completed switch.
      if (!(reason instanceof ApiError) || reason.status >= 500) {
        const current = await read('/session', decodeBootstrap).catch(() => undefined);
        if (current?.snapshot.device?.id === id) {
          applySession(current);
          show(current.snapshot);
          return;
        }
      }
      const message =
        reason instanceof Error && reason.message === 'conflict' ? 'deviceSwitchBusy' : 'deviceSwitchError';
      if (fromSettings) setNotice(message);
      else setError(message);
    } finally {
      setBusy(false);
    }
  }
  // The session may be renewed while the question is open.
  const newestCsrf = useRef(csrf);
  newestCsrf.current = csrf;
  async function disconnect() {
    if (!(await input.ask('logoutPrompt'))) return;
    try {
      const result = await read('/logout', decodeLogout, 'POST', {}, newestCsrf.current);
      clearDevice();
      input.forgetMaps();
      changeMode(true);
      if (result.vaultIssue === 'cleanupPending') setNotice('vaultCleanupPending');
    } catch (reason) {
      // The gateway names why it refused, for example an account that may only view.
      setNotice(reason instanceof ApiError && reason.status === 403 ? (reason.message as TextKey) : 'unavailable');
    }
  }
  const connectLabel: TextKey = needsLogin
    ? 'reauthRequired'
    : realState.device
      ? 'liveMode'
      : realState.connection === 'selectDevice'
        ? 'selectDevice'
        : 'connect';
  return {
    busy,
    open,
    error,
    needsLogin,
    connectLabel,
    vaultMessage: realState.vaultIssue && vaultMessages[realState.vaultIssue],
    openConnection,
    login,
    chooseDevice,
    disconnect,
    close: () => setOpen(false),
  };
}

export type Account = ReturnType<typeof useAccount>;
