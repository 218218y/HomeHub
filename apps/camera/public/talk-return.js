// CW300 qualification measured the echo arriving about 0.9–1.1 seconds after
// sending. Include browser batching and variability around the measured range.
export const cw300EchoWindow = { earliest: 0.65, latest: 1.35 };

// Anchor suppression to the buffered media edge at capture. A slow player or
// a live-edge seek then moves the playback and its suppression together.
export function echoPlayback(video, mute, clock = globalThis) {
  const ranges = [];
  let muted = false;
  let timer;

  function update() {
    const at = video.currentTime;
    while (ranges[0]?.until <= at) ranges.shift();
    const active = Boolean(ranges[0] && ranges[0].from <= at);
    if (!ranges.length && timer !== undefined) {
      clock.clearInterval(timer);
      timer = undefined;
    }
    if (active !== muted) {
      muted = active;
      mute(muted);
    }
  }

  return {
    suppress(from, until) {
      if (!Number.isFinite(from) || !Number.isFinite(until) || from >= until || until <= video.currentTime) return;
      const last = ranges.at(-1);
      if (last && last.until >= from) {
        last.from = Math.min(last.from, from);
        last.until = Math.max(last.until, until);
      } else ranges.push({ from, until });
      update();
      timer ??= clock.setInterval(update, 20);
    },
    close() {
      ranges.length = 0;
      update();
    },
  };
}

export function filterTalkReturn(player, mute, failed) {
  const playback = echoPlayback(player.video, mute);
  const worker = new Worker(new URL('./talk-voice.js', import.meta.url), { type: 'module' });
  const initialized = Promise.withResolvers();
  let ready = false;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timeout);
    worker.terminate();
    playback.close();
    initialized.resolve();
  }
  function fail() {
    if (closed) return;
    close();
    failed();
  }
  const timeout = setTimeout(fail, 5000);
  worker.onerror = fail;
  worker.onmessage = ({ data }) => {
    if (closed) return;
    if (data.failed) return fail();
    if (data.ready) {
      clearTimeout(timeout);
      ready = true;
      initialized.resolve();
    } else playback.suppress(data.from + cw300EchoWindow.earliest, data.until + cw300EchoWindow.latest);
  };
  return { close, initialized: initialized.promise, reference(pcm) {
    if (ready && !closed) {
      const ranges = player.video.buffered;
      const edge = ranges.length ? ranges.end(ranges.length - 1) : undefined;
      worker.postMessage({ pcm, edge }, [pcm.buffer]);
    }
  } };
}
