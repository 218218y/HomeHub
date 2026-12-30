import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import test from 'node:test';

function fixture() {
  const messages = [];
  let Processor;
  const context = createContext({
    currentFrame: 0,
    AudioWorkletProcessor: class {
      port = {
        postMessage(data, transfer) {
          messages.push(structuredClone(data, { transfer }));
        },
      };
    },
    registerProcessor(name, type) {
      assert.equal(name, 'homehub-talk-capture');
      Processor = type;
    },
  });
  runInContext(readFileSync(new URL('../../../shared/ui/talk-capture.js', import.meta.url), 'utf8'), context);
  const capture = new Processor();
  return {
    capture,
    messages,
    advance(count, available = true) {
      for (let i = 0; i < count; i++) {
        const input = new Float32Array(128).fill(0.25);
        assert.equal(capture.process(available ? [[input]] : []), true);
        context.currentFrame += 128;
      }
    },
    acknowledge(sequence) {
      capture.port.onmessage({ data: { ack: sequence } });
    },
  };
}

test('worklet preserves 20 ms blocks and their original sample clock across render quanta', () => {
  const f = fixture();
  f.advance(30);
  assert.deepEqual(
    f.messages.map(m => [m.sequence, m.startFrame, m.samples.length]),
    [
      [0, 0, 960],
      [1, 960, 960],
      [2, 1920, 960],
      [3, 2880, 960],
    ],
  );
  assert.ok(f.messages.every(m => m.samples.every(x => x === 0.25)));
});

test('worklet bounds a stalled main thread and resumes with new speech rather than replaying old blocks', () => {
  const f = fixture();
  f.advance(150); // twenty 20 ms blocks; only twelve may be outstanding
  assert.equal(f.messages.length, 12);
  f.acknowledge(0);
  f.acknowledge(0); // duplicate cannot create another credit
  f.advance(15);
  assert.equal(f.messages.length, 13);
  assert.equal(f.messages.at(-1).sequence, 20);
  assert.equal(f.messages.at(-1).startFrame, 19200);
});

test('missing microphone input cannot splice a pre-gap partial block into the next frame', () => {
  const f = fixture();
  f.advance(3);
  f.advance(2, false);
  f.advance(8);
  assert.equal(f.messages.length, 1);
  assert.equal(f.messages[0].startFrame, 640);
});
