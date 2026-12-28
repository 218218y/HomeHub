// Answers recordings in place of the camera service, over both ways that a page asks for them: it watches over a
// WebSocket (public/archive-socket.js) and downloads over HTTP. The handler receives a Playwright route, or an object
// with the same methods.
const recordings = /\/archive\/\d+/;
const watched = url => url.pathname.endsWith('/stream') && url.searchParams.get('mode') === 'read';

function socketRoute(socket) {
  const address = new URL(socket.url());
  const query = new URLSearchParams(address.searchParams);
  const [id, start, tab] = ['id', 'start', 'tab'].map(name => query.get(name));
  for (const name of ['id', 'mode', 'start', 'tab']) query.delete(name);
  const url = new URL(
    address.pathname.replace(/\/stream$/, '/api/devices/' + id + '/archive/' + start) + '?' + query,
    address.href.replace(/^ws/, 'http'),
  ).href;
  let closed = false;
  socket.onClose(() => (closed = true));
  socket.onMessage(() => {});
  return {
    request: () => ({
      url: () => url,
      method: () => 'GET',
      headers: () => (tab ? { 'x-camera-capture-tab': tab } : {}),
    }),
    /** With `open`, the camera is still recording into this answer. */
    async fulfill({ status = 200, headers = {}, json, body = json === undefined ? '' : JSON.stringify(json), open }) {
      if (closed) return;
      const type = json === undefined ? 'application/octet-stream' : 'application/json';
      socket.send(JSON.stringify({ type: 'answer', status, headers: { 'Content-Type': type, ...headers } }));
      if (body.length) socket.send(Buffer.from(body));
      if (!open) socket.send('{"type":"end"}');
    },
    abort: async () => void socket.close(),
  };
}

exports.routeRecordings = async (page, handler) => {
  const waiting = [];
  await page.route(recordings, handler);
  await page.routeWebSocket(watched, socket => {
    const route = socketRoute(socket);
    const { pathname } = new URL(route.request().url());
    for (const wait of waiting.splice(0)) {
      if (wait.start === undefined || pathname.endsWith('/' + wait.start)) wait.resolve();
      else waiting.push(wait);
    }
    void handler(route);
  });
  return {
    /** The next time that the page asks to watch a recording, or the one that starts at `start`. */
    read: start => new Promise(resolve => waiting.push({ start, resolve })),
  };
};
