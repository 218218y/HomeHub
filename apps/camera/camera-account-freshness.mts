const clockDiscontinuity = 20 * 60 * 1000;

interface SavedAccount {
  id: string;
  state?: string;
  retryAt?: number;
  lastAttempt?: number;
}

export function nextXiaomiAccount(accounts: SavedAccount[] | undefined, now = Date.now()) {
  if (!Array.isArray(accounts)) return null;
  let oldestDue: { id: string; attempt: number } | undefined;
  for (const account of accounts) {
    if (!/^[a-f0-9]{64}$/.test(account?.id ?? '') || account.state === 'authRequired') continue;
    const retryAt = account.retryAt ?? 0;
    if (!Number.isSafeInteger(retryAt)) continue;
    if (retryAt > now && retryAt - now < clockDiscontinuity) continue;
    const attempt = (account.lastAttempt ?? 0) > now ? 0 : (account.lastAttempt ?? 0);
    if (!oldestDue || attempt < oldestDue.attempt) oldestDue = { id: account.id, attempt };
  }
  return oldestDue?.id ?? null;
}
