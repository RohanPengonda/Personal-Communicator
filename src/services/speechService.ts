import type { WordTiming } from '../types';
import { RecognitionTimingTracker } from './wordTimingService';

// Web Speech API interface declarations
interface SpeechRecognitionEvent extends Event {
  resultIndex: number;
  results: SpeechRecognitionResultList;
}

interface SpeechRecognitionErrorEvent extends Event {
  error: string;
}

export interface SpeechTrackerCallbacks {
  onTranscriptUpdate: (fullTranscript: string, interimText: string) => void;
  onVolumeChange: (volume: number) => void;
  onPaceUpdate: (wpm: number) => void;
  onFillerDetected: (count: number, lastFiller: string) => void;
  onWordTimings?: (timings: WordTiming[]) => void;
  onError?: (message: string) => void;
}

export class SpeechTracker {
  private recognition: any = null;
  private audioContext: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private mediaStream: MediaStream | null = null;
  private ownsStream = false;
  private isListening = false;
  private shouldListen = false;
  private fullTranscript = '';
  private startTime = 0;
  private fillerCount = 0;
  private animationFrameId = 0;
  private timingTracker: RecognitionTimingTracker | null = null;
  private restartTimerId = 0;
  private fatalError = false;

  private callbacks: SpeechTrackerCallbacks;

  constructor(callbacks: SpeechTrackerCallbacks) {
    this.callbacks = callbacks;
  }

  public static isSupported(): boolean {
    return !!((window as any).SpeechRecognition || (window as any).webkitSpeechRecognition);
  }

  public async start(stream?: MediaStream) {
    this.fullTranscript = '';
    this.fillerCount = 0;
    this.startTime = Date.now();
    this.shouldListen = true;
    this.fatalError = false;
    this.timingTracker = new RecognitionTimingTracker();

    // 1. Web Speech Recognition Setup
    const SpeechRecognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (SpeechRecognition) {
      const recognition = new SpeechRecognition();
      this.recognition = recognition;
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.lang = 'en-US';

      recognition.onresult = (event: SpeechRecognitionEvent) => {
        this.timingTracker?.observe(event);
        this.emitWordTimings();

        let interim = '';
        let final = '';

        for (let i = event.resultIndex; i < event.results.length; i++) {
          const transcriptChunk = event.results[i][0].transcript;
          if (event.results[i].isFinal) {
            final += transcriptChunk + ' ';
          } else {
            interim += transcriptChunk;
          }
        }

        if (final) {
          this.fullTranscript += final;
          this.checkFillers(final);
        }

        const currentTotal = this.fullTranscript + interim;
        this.callbacks.onTranscriptUpdate(this.fullTranscript, interim);
        this.calculatePace(currentTotal);
      };

      recognition.onerror = (err: SpeechRecognitionErrorEvent) => {
        console.warn('Speech recognition error:', err.error);
        if (!this.shouldListen) return;
        if (err.error === 'not-allowed' || err.error === 'service-not-allowed') {
          this.fatalError = true;
          this.callbacks.onError?.('Speech recognition permission was denied. Check microphone permissions and try again.');
          return;
        }
        if (err.error === 'audio-capture') {
          this.fatalError = true;
          this.callbacks.onError?.('No microphone was available for speech recognition.');
          return;
        }
        // 'no-speech', 'network', and transient errors can be recovered by onend restart.
      };

      recognition.onend = () => {
        this.isListening = false;
        if (!this.shouldListen || this.fatalError || this.recognition !== recognition) return;
        if (this.restartTimerId) window.clearTimeout(this.restartTimerId);
        this.restartTimerId = window.setTimeout(() => {
          this.restartTimerId = 0;
          if (!this.shouldListen || this.fatalError || this.recognition !== recognition) return;
          try {
            recognition.start();
            this.isListening = true;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            // InvalidStateError means it's already running; ignore.
            if (/started|invalid state/i.test(message)) {
              this.isListening = true;
              return;
            }
            console.warn('Speech recognition restart issue:', error);
          }
        }, 250);
      };

      try {
        recognition.start();
        this.isListening = true;
      } catch (e) {
        console.warn('Speech recognition start issue:', e);
        this.callbacks.onError?.('Speech recognition could not be started in this browser.');
      }
    } else {
      console.warn('Web Speech API not natively supported in this browser.');
      this.callbacks.onError?.('Speech recognition is not supported in this browser. Use Chrome or Edge.');
    }

    // 2. Web Audio Analyser Setup
    try {
      if (stream) {
        this.mediaStream = stream;
        this.ownsStream = false;
      } else {
        this.mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        this.ownsStream = true;
      }

      this.audioContext = new (window.AudioContext || (window as any).webkitAudioContext)();
      const source = this.audioContext.createMediaStreamSource(this.mediaStream);
      this.analyser = this.audioContext.createAnalyser();
      this.analyser.fftSize = 256;
      source.connect(this.analyser);

      this.monitorVolume();
    } catch (err) {
      console.warn('Could not initialize Web Audio Analyser:', err);
    }
  }

  public async stop(): Promise<void> {
    this.shouldListen = false;
    this.isListening = false;

    if (this.restartTimerId) {
      window.clearTimeout(this.restartTimerId);
      this.restartTimerId = 0;
    }

    if (this.animationFrameId) {
      cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = 0;
    }
    this.analyser = null;

    // Only stop tracks we created. A shared camera/mic stream belongs to the
    // component that supplied it.
    const stream = this.mediaStream;
    const ownsStream = this.ownsStream;
    this.mediaStream = null;
    this.ownsStream = false;
    if (ownsStream) {
      stream?.getTracks().forEach((track) => track.stop());
    }

    const audioContext = this.audioContext;
    this.audioContext = null;
    if (audioContext && audioContext.state !== 'closed') {
      try {
        await audioContext.close();
      } catch (error) {
        console.warn('Could not close audio context:', error);
      }
    }

    const recognition = this.recognition;
    this.recognition = null;
    if (!recognition) return;

    await new Promise<void>((resolve) => {
      let done = false;
      let timeoutId = 0;
      const finish = () => {
        if (done) return;
        done = true;
        window.clearTimeout(timeoutId);
        recognition.onend = null;
        this.emitWordTimings();
        resolve();
      };
      timeoutId = window.setTimeout(finish, 400);
      recognition.onend = finish;
      try {
        recognition.stop();
      } catch {
        finish();
      }
    });
  }

  private emitWordTimings() {
    if (!this.callbacks.onWordTimings || !this.timingTracker) return;
    this.callbacks.onWordTimings(this.timingTracker.getTimings());
  }

  private checkFillers(newText: string) {
    const fillers = /\b(um|uh|like|basically|you know|honestly|sort of|kind of)\b/gi;
    const matches = newText.match(fillers);
    if (matches && matches.length > 0) {
      this.fillerCount += matches.length;
      this.callbacks.onFillerDetected(this.fillerCount, matches[matches.length - 1]);
    }
  }

  private calculatePace(transcript: string) {
    const elapsedMinutes = (Date.now() - this.startTime) / 60000;
    if (elapsedMinutes <= 0.05) return;

    const words = transcript.trim().split(/\s+/).filter(Boolean).length;
    const wpm = Math.round(words / elapsedMinutes);
    this.callbacks.onPaceUpdate(wpm);
  }

  private monitorVolume() {
    if (!this.analyser || !this.isListening) return;

    const buffer = new Uint8Array(this.analyser.frequencyBinCount);
    this.analyser.getByteFrequencyData(buffer);

    let sum = 0;
    for (let i = 0; i < buffer.length; i++) {
      sum += buffer[i];
    }
    const average = sum / buffer.length; // 0 to 255
    const normalizedVolume = Math.min(100, Math.round((average / 128) * 100));

    this.callbacks.onVolumeChange(normalizedVolume);

    this.animationFrameId = requestAnimationFrame(() => this.monitorVolume());
  }

  public getFinalTranscript(): string {
    return this.fullTranscript;
  }
}
