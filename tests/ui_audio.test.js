'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

async function loadAudio() {
  return import('../public/audio-gate.mjs');
}

test('AudioGate: pre-roll is emitted on the first loud frame', async () => {
  const { AudioGate } = await loadAudio();
  const gate = new AudioGate({ sensitivity: 0.02, hangoverMs: 250, prerollMs: 60, frameMs: 20 });
  // 5 quiet frames > 3-frame pre-roll cap, so only the three newest survive.
  for (let i = 0; i < 5; i += 1) {
    const result = gate.pushFrame({ rms: 0.01, pcm: Int16Array.of(i) });
    assert.equal(result.frames.length, 0);
  }
  const opened = gate.pushFrame({ rms: 0.05, pcm: Int16Array.of(99) });
  assert.equal(opened.open, true);
  assert.equal(opened.justOpened, true);
  assert.equal(opened.frames.length, 4, '3 pre-roll frames + current');
  assert.deepEqual(
    opened.frames.map((frame) => frame.pcm[0]),
    [2, 3, 4, 99],
  );
});

test('AudioGate: hysteresis keeps the gate open between open/close thresholds', async () => {
  const { AudioGate } = await loadAudio();
  const gate = new AudioGate({ sensitivity: 0.02, hangoverMs: 250, prerollMs: 0, frameMs: 20 });
  gate.pushFrame({ rms: 0.05 });
  assert.equal(gate.isOpen, true);
  // 0.02 is below the open threshold (0.025) but above the close threshold (0.015).
  const mid = gate.pushFrame({ rms: 0.02 });
  assert.equal(mid.open, true);
  assert.equal(mid.frames.length, 1);
});

test('AudioGate: hangover delays close and then stops emitting', async () => {
  const { AudioGate } = await loadAudio();
  const gate = new AudioGate({ sensitivity: 0.02, hangoverMs: 100, prerollMs: 0, frameMs: 20 });
  gate.pushFrame({ rms: 0.05 });
  let emitted = 0;
  let closed = false;
  for (let i = 0; i < 10; i += 1) {
    const result = gate.pushFrame({ rms: 0.001 });
    emitted += result.frames.length;
    if (result.justClosed) {
      closed = true;
      break;
    }
  }
  assert.equal(closed, true);
  assert.equal(emitted, 5, '100 ms hangover / 20 ms frames');
});

test('AudioGate: closes silently, never emits a frame after close without a new open', async () => {
  const { AudioGate } = await loadAudio();
  const gate = new AudioGate({ sensitivity: 0.02, hangoverMs: 0, prerollMs: 0, frameMs: 20 });
  gate.pushFrame({ rms: 0.05 });
  const closed = gate.pushFrame({ rms: 0.001 });
  assert.equal(closed.justClosed, true);
  assert.equal(closed.frames.length, 0);
  const quiet = gate.pushFrame({ rms: 0.001 });
  assert.equal(quiet.frames.length, 0);
  assert.equal(quiet.open, false);
});

test('AudioGate: sensitivity changes apply live and flush resets state', async () => {
  const { AudioGate } = await loadAudio();
  const gate = new AudioGate({ sensitivity: 0.02, prerollMs: 0, hangoverMs: 0 });
  assert.equal(gate.pushFrame({ rms: 0.03 }).open, true);
  gate.flush();
  assert.equal(gate.isOpen, false);
  assert.equal(gate.pushFrame({ rms: 0.03 }).open, true);
  gate.configure({ sensitivity: 0.1, prerollMs: 0, hangoverMs: 0 });
  gate.flush();
  assert.equal(gate.pushFrame({ rms: 0.03 }).open, false, '0.03 is now below the 0.125 open threshold');
  assert.equal(gate.pushFrame({ rms: 0.2 }).open, true);
});

test('rmsFromPcm16 normalises signed PCM', async () => {
  const { rmsFromPcm16 } = await loadAudio();
  const pcm = new Int16Array(320).fill(16384);
  assert.ok(Math.abs(rmsFromPcm16(pcm) - 0.5) < 0.001);
  assert.equal(rmsFromPcm16(new Int16Array(0)), 0);
});

test('StreamingResampler produces the expected output length for 48k -> 16k and 16k -> 16k', async () => {
  const { StreamingResampler } = await loadAudio();
  const down = new StreamingResampler(48000, 16000);
  const out = down.process(new Float32Array(480).fill(0.25));
  assert.ok(out.length >= 158 && out.length <= 162, `got ${out.length}`);
  assert.ok(Math.abs(out[10] - 0.25) < 1e-6);

  const same = new StreamingResampler(16000, 16000);
  const passthrough = same.process(new Float32Array(160).fill(-0.5));
  assert.equal(passthrough.length, 160);
  assert.ok(Math.abs(passthrough[50] + 0.5) < 1e-6);
});
