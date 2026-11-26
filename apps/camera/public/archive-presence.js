const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('camera-hub-archive') : undefined;
const owner = crypto.randomUUID();
const peers = new Map();
let group;
let heartbeat;
const lifetime = 45000;

function announce() {
  channel?.postMessage({ owner, group });
}

export function claimArchive(next) {
  if (next === group) return;
  group = next;
  clearInterval(heartbeat);
  announce();
  if (channel && group) heartbeat = setInterval(announce, 8000);
}

export function watchArchives(changed) {
  if (!channel) return;
  let expiry;
  function update() {
    clearTimeout(expiry);
    const now = Date.now();
    for (const [id, claim] of peers) if (claim.until <= now) peers.delete(id);
    changed(new Set([...peers.values()].map(claim => claim.group)));
    if (peers.size) expiry = setTimeout(update, Math.min(...[...peers.values()].map(claim => claim.until)) - now);
  }
  channel.addEventListener('message', ({ data }) => {
    if (!data || typeof data.owner !== 'string') return;
    if (/^[a-f0-9]{24}$/.test(data.group)) peers.set(data.owner, { group: data.group, until: Date.now() + lifetime });
    else peers.delete(data.owner);
    update();
  });
  channel.postMessage({ discover: true });
}

channel?.addEventListener('message', ({ data }) => {
  if (data?.discover === true && group) announce();
});
window.addEventListener('pagehide', () => claimArchive(undefined));
