// Records the camera + microphone stream so a session can be replayed later.
export class SessionRecorder {
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];

  public start(stream: MediaStream): boolean {
    if (typeof MediaRecorder === 'undefined') return false;

    const mimeType = [
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm',
      'video/mp4'
    ].find((type) => MediaRecorder.isTypeSupported(type));

    try {
      this.recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    } catch {
      this.recorder = null;
      return false;
    }

    this.chunks = [];
    this.recorder.ondataavailable = (event) => {
      if (event.data.size > 0) this.chunks.push(event.data);
    };
    this.recorder.start(1000);
    return true;
  }

  public stop(timeoutMs = 2000): Promise<Blob | null> {
    const recorder = this.recorder;
    this.recorder = null;

    const buildBlob = () => this.chunks.length
      ? new Blob(this.chunks, { type: recorder?.mimeType || 'video/webm' })
      : null;

    if (!recorder || recorder.state === 'inactive') {
      const blob = buildBlob();
      this.chunks = [];
      return Promise.resolve(blob);
    }

    return new Promise((resolve) => {
      let done = false;
      let timeoutId: number | null = null;
      const finish = (blob: Blob | null) => {
        if (done) return;
        done = true;
        if (timeoutId !== null) window.clearTimeout(timeoutId);
        recorder.onstop = null;
        recorder.onerror = null;
        this.chunks = [];
        resolve(blob);
      };

      recorder.onstop = () => finish(buildBlob());
      recorder.onerror = (event) => {
        console.warn('MediaRecorder error:', event);
        finish(buildBlob());
      };
      timeoutId = window.setTimeout(() => {
        console.warn('MediaRecorder stop timed out; saving without the recording.');
        try {
          if (recorder.state !== 'inactive') recorder.stop();
        } catch {
          // The recorder may already have stopped; finish still resolves.
        }
        finish(buildBlob());
      }, timeoutMs);

      try {
        recorder.stop();
      } catch (error) {
        console.warn('Could not stop MediaRecorder:', error);
        finish(buildBlob());
      }
    });
  }
}
