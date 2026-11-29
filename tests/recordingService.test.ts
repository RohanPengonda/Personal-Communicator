import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionRecorder } from '../src/services/recordingService.ts';

class FakeMediaRecorder {
  static last: FakeMediaRecorder | null = null;

  state: 'inactive' | 'recording' = 'inactive';
  mimeType = 'video/webm';
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  private emitStopEvent = true;

  static isTypeSupported(type: string) {
    return type === 'video/webm';
  }

  constructor(_stream: unknown, _options?: unknown) {
    FakeMediaRecorder.last = this;
  }

  start() {
    this.state = 'recording';
  }

  stop() {
    this.state = 'inactive';
    if (this.emitStopEvent) queueMicrotask(() => this.onstop?.());
  }

  emitData(text: string) {
    this.ondataavailable?.({ data: new Blob([text]) });
  }

  emitError() {
    this.onerror?.(new Event('error'));
  }

  suppressStopEvent() {
    this.emitStopEvent = false;
  }
}

const globalWithDom = globalThis as any;
const originalMediaRecorder = globalWithDom.MediaRecorder;
const originalWindow = globalWithDom.window;

globalWithDom.MediaRecorder = FakeMediaRecorder;
globalWithDom.window = { setTimeout, clearTimeout };

test.after(() => {
  globalWithDom.MediaRecorder = originalMediaRecorder;
  globalWithDom.window = originalWindow;
});

function startRecorder() {
  const recorder = new SessionRecorder();
  assert.equal(recorder.start({} as any), true);
  return { recorder, fake: FakeMediaRecorder.last! };
}

test('SessionRecorder.stop resolves with the collected chunks', async () => {
  const { recorder, fake } = startRecorder();
  fake.emitData('first');
  fake.emitData('second');

  const blob = await recorder.stop(50);

  assert.ok(blob);
  assert.equal(await blob!.text(), 'firstsecond');
  assert.equal(fake.onstop, null);
  assert.equal(fake.onerror, null);
});

test('SessionRecorder.stop resolves partial output on recorder error', async () => {
  const { recorder, fake } = startRecorder();
  fake.emitData('partial');

  const pending = recorder.stop(50);
  fake.emitError();
  const blob = await pending;

  assert.ok(blob);
  assert.equal(await blob!.text(), 'partial');
});

test('SessionRecorder.stop times out instead of hanging forever', async () => {
  const { recorder, fake } = startRecorder();
  fake.emitData('saved');
  fake.suppressStopEvent();

  const startedAt = Date.now();
  const blob = await recorder.stop(20);

  assert.ok(Date.now() - startedAt < 1000);
  assert.ok(blob);
  assert.equal(await blob!.text(), 'saved');
});
