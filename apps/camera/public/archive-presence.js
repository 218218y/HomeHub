const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('camera-hub-archive') : undefined;
const owner = crypto.randomUUID();
/** @type {Map<string, {groups: string[], until: number}>} */
const peers = new Map();
/** @type {string[]} */
let groups = [];
/** @type {ReturnType<typeof setInterval> | undefined} */
let heartbeat;
const lifetime = 45000;

function announce() {
  channel?.postMessage({ owner, groups, group: groups[0] });
}

/** @param {string | undefined} next */
export function claimArchive(next) {
  claimArchives(next ? [next] : []);
}

/** @param {string[]} next */
export function claimArchives(next) {
  const unique = [...new Set(next)].sort();
  if (unique.length === groups.length && unique.every((group, index) => group === groups[index])) return;
  groups = unique;
  clearInterval(heartbeat);
  announce();
  if (channel && groups.length) heartbeat = setInterval(announce, 8000);
}

/** @param {(groups: Set<string>) => void} changed */
export function watchArchives(changed) {
  if (!channel) return;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let expiry;
  function update() {
    clearTimeout(expiry);
    const now = Date.now();
    for (const [id, claim] of peers) if (claim.until <= now) peers.delete(id);
    changed(new Set([...peers.values()].flatMap(claim => claim.groups)));
    if (peers.size) expiry = setTimeout(update, Math.min(...[...peers.values()].map(claim => claim.until)) - now);
  }
  channel.addEventListener('message', ({ data }) => {
    if (!data || typeof data.owner !== 'string') return;
    const claimed = (Array.isArray(data.groups) ? data.groups.slice(0, 12) : [data.group]).filter(
      /** @param {unknown} group @returns {group is string} */
      group => typeof group === 'string' && /^[a-f0-9]{24}$/.test(group),
    );
    if (claimed.length) peers.set(data.owner, { groups: claimed, until: Date.now() + lifetime });
    else peers.delete(data.owner);
    update();
  });
  channel.postMessage({ discover: true });
}

channel?.addEventListener('message', ({ data }) => {
  if (data?.discover === true && groups.length) announce();
});
window.addEventListener('pagehide', () => claimArchive(undefined));
