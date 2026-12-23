const clockDiscontinuity = 20 * 60 * 1000;

export function nextXiaomiAccount(accounts, now = Date.now()) {
  if (!Array.isArray(accounts)) return null;
  let oldestDue;
  for (const account of accounts) {
    if (!/^[a-f0-9]{64}$/.test(account?.id ?? '') || account.state === 'authRequired') continue;
    const retryAt = account.retryAt ?? 0;
    if (!Number.isSafeInteger(retryAt)) continue;
    if (retryAt > now && retryAt - now < clockDiscontinuity) continue;
    const attempt = account.lastAttempt > now ? 0 : (account.lastAttempt ?? 0);
    if (!oldestDue || attempt < oldestDue.attempt) oldestDue = { id: account.id, attempt };
  }
  return oldestDue?.id ?? null;
}
