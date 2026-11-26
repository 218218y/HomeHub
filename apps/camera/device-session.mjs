const maxPacket = 4 * 1024 * 1024;

export function connectDeviceSession(worker, receive, closed) {
  let pending = Buffer.alloc(0);
  let counter = 0;
  worker.stdout.on('data', chunk => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length >= 9) {
      const length = pending.readUInt32BE(5);
      if (length > maxPacket) {
        worker.kill();
        return;
      }
      if (pending.length < length + 9) return;
      receive(String.fromCharCode(pending[0]), pending.readUInt32BE(1), pending.subarray(9, length + 9));
      pending = pending.subarray(length + 9);
    }
  });
  worker.once('close', closed);
  return {
    command(operation, fields = {}, id = ++counter) {
      worker.stdin.write(JSON.stringify({ id, operation, ...fields }) + '\n');
      return id;
    },
    stop() {
      worker.stdin.end();
      const deadline = setTimeout(() => worker.kill(), 1700).unref();
      worker.once('close', () => clearTimeout(deadline));
    },
  };
}
