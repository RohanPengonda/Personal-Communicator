import React, { useState, useEffect, useRef, useCallback } from 'react';
import type { Session, TrainingMode, WordTiming } from '../../types';
import { SpeechTracker } from '../../services/speechService';
import { evaluateSession } from '../../services/aiCoachService';
import { SessionRecorder } from '../../services/recordingService';
import { api } from '../../services/api';
import { Video, VideoOff, Mic, Square, Sparkles, Activity, AlertCircle, Eye } from 'lucide-react';

interface LiveCoachModeProps {
  onSessionComplete: (session: Session) => void;
  previousAttemptSession?: Session | null;
  onDirtyChange?: (dirty: boolean) => void;
}

export const LiveCoachMode: React.FC<LiveCoachModeProps> = ({
  onSessionComplete,
  previousAttemptSession,
  onDirtyChange
}) => {
  const [isRecording, setIsRecording] = useState(false);
  const [transcript, setTranscript] = useState('');
  const [interimText, setInterimText] = useState('');
  const [volume, setVolume] = useState(0);
  const [paceWpm, setPaceWpm] = useState(0);
  const [fillerCount, setFillerCount] = useState(0);
  const [timerSeconds, setTimerSeconds] = useState(0);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [cameraActive, setCameraActive] = useState(false);
  const [cameraBusy, setCameraBusy] = useState(false);
  const [noSpeech, setNoSpeech] = useState(false);
  const [warning, setWarning] = useState('');

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<SessionRecorder | null>(null);
  const speechTrackerRef = useRef<SpeechTracker | null>(null);
  const wordTimingsRef = useRef<WordTiming[]>([]);

  useEffect(() => {
    const hasDraft = transcript.trim().length > 0 || interimText.trim().length > 0;
    onDirtyChange?.(isRecording || isAnalyzing || hasDraft);
  }, [interimText, isAnalyzing, isRecording, onDirtyChange, transcript]);

  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  const timerRef = useRef<number | null>(null);
  const mediaKindRef = useRef<'video' | 'audio'>('audio');

  const [analyzeError, setAnalyzeError] = useState('');
  const analyzeAbortRef = useRef<AbortController | null>(null);

  const stopRecorder = useCallback(async () => {
    const recorder = recorderRef.current;
    recorderRef.current = null;
    if (!recorder) return null;
    try {
      return await recorder.stop();
    } catch (error) {
      console.warn('Could not stop recorder:', error);
      return null;
    }
  }, []);

  const stopTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const stopTracker = useCallback(async () => {
    const tracker = speechTrackerRef.current;
    speechTrackerRef.current = null;
    if (!tracker) return;
    try {
      await tracker.stop();
    } catch (error) {
      console.warn('Could not stop speech tracker:', error);
    }
  }, []);

  const releaseStream = useCallback(() => {
    const stream = streamRef.current;
    streamRef.current = null;
    stream?.getTracks().forEach((track) => track.stop());
    if (videoRef.current) videoRef.current.srcObject = null;
  }, []);

  // No media is requested on mount. The microphone starts only when a session
  // begins, and the camera is a separate opt-in toggle.
  useEffect(() => () => {
    stopTimer();
    void stopTracker();
    void stopRecorder();
    analyzeAbortRef.current?.abort();
    releaseStream();
  }, [releaseStream, stopRecorder, stopTimer, stopTracker]);

  const toggleCamera = async () => {
    if (cameraBusy || isRecording) return;

    if (cameraActive) {
      releaseStream();
      setCameraActive(false);
      return;
    }

    setCameraBusy(true);
    setWarning('');
    releaseStream();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
      if (!videoRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      streamRef.current = stream;
      videoRef.current.srcObject = stream;
      setCameraActive(true);
    } catch (error) {
      console.warn('Camera access denied or unavailable:', error);
      setCameraActive(false);
      setWarning('Camera could not be started. You can still practice with microphone only.');
    } finally {
      setCameraBusy(false);
    }
  };

  const ensureAudioStream = async (): Promise<MediaStream | null> => {
    const current = streamRef.current;
    const hasLiveAudio = current?.getAudioTracks().some((track) => track.readyState === 'live');
    const hasLiveVideo = current?.getVideoTracks().some((track) => track.readyState === 'live');
    if (current && hasLiveAudio && (!cameraActive || hasLiveVideo)) return current;

    if (cameraActive && !hasLiveVideo) setCameraActive(false);
    releaseStream();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!videoRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return null;
      }
      streamRef.current = stream;
      return stream;
    } catch (error) {
      console.warn('Microphone access denied or unavailable:', error);
      setWarning('Microphone could not be started. Check browser permissions and try again.');
      return null;
    }
  };

  const handleStartRecording = async () => {
    setTranscript('');
    setInterimText('');
    setFillerCount(0);
    setPaceWpm(0);
    setTimerSeconds(0);
    setNoSpeech(false);
    setWarning('');
    setAnalyzeError('');
    wordTimingsRef.current = [];
    setIsRecording(true);

    if (!SpeechTracker.isSupported()) {
      setIsRecording(false);
      setWarning('Speech recognition is not supported in this browser. Use Chrome or Edge for Live Coach.');
      return;
    }

    const stream = await ensureAudioStream();
    if (!stream) {
      setIsRecording(false);
      return;
    }

    // Remember whether this take actually has a picture, so an audio-only
    // session is saved and labeled as audio instead of pretending to be video.
    mediaKindRef.current = stream.getVideoTracks().length > 0 ? 'video' : 'audio';

    const recorder = new SessionRecorder();
    if (recorder.start(stream)) recorderRef.current = recorder;

    const tracker = new SpeechTracker({
      onTranscriptUpdate: (full, interim) => {
        setTranscript(full);
        setInterimText(interim);
      },
      onVolumeChange: (vol) => setVolume(vol),
      onPaceUpdate: (wpm) => setPaceWpm(wpm),
      onFillerDetected: (count, _word) => {
        setFillerCount(count);
      },
      onWordTimings: (timings) => {
        wordTimingsRef.current = timings;
      },
      onError: (message) => {
        setWarning(message);
      }
    });

    speechTrackerRef.current = tracker;

    try {
      await tracker.start(stream);
    } catch (error) {
      console.warn('Speech recognition start failed:', error);
      await stopTracker();
      await stopRecorder();
      if (!cameraActive) releaseStream();
      setIsRecording(false);
      setWarning('Speech recognition could not be started. Check microphone permissions and try Chrome or Edge.');
      return;
    }

    stopTimer();
    timerRef.current = window.setInterval(() => {
      setTimerSeconds((prev) => prev + 1);
    }, 1000);
  };

  const handleStopRecording = async () => {
    setIsRecording(false);
    stopTimer();
    await stopTracker();
    const recording = await stopRecorder();
    // The session is over: release the camera/microphone immediately instead of
    // leaving the camera light on while the evaluation and upload run.
    releaseStream();
    setCameraActive(false);
    const sessionId = `sess-${crypto.randomUUID()}`;

    const finalTranscript = (transcript + ' ' + interimText).trim();
    const wordTimings: WordTiming[] = wordTimingsRef.current;

    if (!finalTranscript) {
      setNoSpeech(true);
      return;
    }

    setIsAnalyzing(true);
    setAnalyzeError('');

    const evalInput = {
      mode: 'LIVE_COACH' as TrainingMode,
      contextPrompt: 'Live Speech Coaching & Real-time Evaluation',
      targetAudience: 'General Audience',
      transcript: finalTranscript,
      durationSeconds: Math.max(10, timerSeconds),
      wordTimings,
      previousAttemptSession
    };

    const controller = new AbortController();
    analyzeAbortRef.current = controller;
    try {
      const evalResult = await evaluateSession(evalInput, controller.signal);
      let mediaUrl: string | undefined;
      if (recording) {
        try {
          mediaUrl = await api.uploadRecording(sessionId, recording);
        } catch (error) {
          console.warn('Recording upload failed:', error);
          setWarning('The recording could not be uploaded. The session will still be saved without it.');
        }
      }

      const attemptNum = previousAttemptSession ? previousAttemptSession.attemptNumber + 1 : 1;

      const newSession: Session = {
        id: sessionId,
        timestamp: new Date().toISOString(),
        mode: 'LIVE_COACH',
        modeLabel: 'Live Coach Session',
        durationSeconds: Math.max(10, timerSeconds),
        contextPrompt: 'Live Speech Coaching',
        transcript: finalTranscript,
        score: evalResult.score,
        utterances: [
          {
            id: 'u-1',
            speaker: 'USER',
            timestamp: '00:00',
            text: finalTranscript,
            metrics: { paceWPM: paceWpm, fillerCount }
          }
        ],
        metrics: evalResult.metrics,
        replays: evalResult.replays,
        whyCoaching: evalResult.whyCoaching,
        attemptNumber: attemptNum,
        previousAttemptId: previousAttemptSession?.id,
        deltas: evalResult.deltas,
        oneThingToPractice: evalResult.oneThingToPractice,
        mediaUrl,
        mediaKind: recording ? mediaKindRef.current : undefined,
        evaluationSource: evalResult.source,
        wordTimings
      };

      onSessionComplete(newSession);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        setAnalyzeError('Analysis cancelled. You can start a new session.');
        return;
      }
      console.error('Live Coach evaluation failed:', error);
      setAnalyzeError('Could not analyze this session. Check the server and try again.');
    } finally {
      if (analyzeAbortRef.current === controller) analyzeAbortRef.current = null;
      setIsAnalyzing(false);
    }
  };

  const formatTimer = (secs: number) => {
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  };

  return (
    <div className="practice-layout">
      <header className="practice-header">
        <div>
          <p className="eyebrow">Live Coach</p>
          <h1>Speak with clarity</h1>
          <p>Use your microphone for coaching. Camera is optional and off by default.</p>
        </div>
        <div className="timer-card">
          <span className={isRecording ? 'live-dot is-live' : 'live-dot'} />
          <strong>{formatTimer(timerSeconds)}</strong>
        </div>
      </header>

      <div className="live-grid">
        <div className={cameraActive ? 'camera-card' : 'camera-card camera-off'}>
          <video ref={videoRef} autoPlay playsInline muted />
          {!cameraActive && (
            <div className="camera-empty">
              <VideoOff className="w-8 h-8" />
              <strong>Camera off</strong>
              <span>Voice practice works without it. Turn it on only if you want a video recording.</span>
            </div>
          )}
          {isRecording && (
            <div className="live-metrics">
              <span><Activity className="w-4 h-4" /> {paceWpm || 140} WPM</span>
              {fillerCount > 0 && <span><AlertCircle className="w-4 h-4" /> {fillerCount} fillers</span>}
              <span>{cameraActive ? <Eye className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
                {cameraActive ? ' Camera' : ' Audio only'}
              </span>
            </div>
          )}
        </div>

        <aside className="coach-panel">
          <div>
            <p className="eyebrow">Live telemetry</p>
            <div className="volume-row">
              <span>Audio input</span><strong>{volume}%</strong>
            </div>
            <div className="volume-track"><div style={{ width: `${volume}%` }} /></div>
            <div className="stat-grid">
              <div><span>Filler words</span><strong>{fillerCount}</strong></div>
              <div><span>Speaking pace</span><strong>{paceWpm || 140}</strong></div>
            </div>
            <div className="live-transcript">
              <span>Live transcript</span>
              <p>{transcript} <mark>{interimText}</mark></p>
            </div>
          </div>
          <button
            onClick={() => void toggleCamera()}
            disabled={isRecording || cameraBusy}
            aria-pressed={cameraActive}
            className="secondary-button camera-toggle"
            title={cameraActive ? 'Turn camera off' : 'Turn camera on'}
          >
            {cameraActive ? <Video className="w-4 h-4" /> : <VideoOff className="w-4 h-4" />}
            {cameraBusy ? 'Enabling camera…' : `Camera ${cameraActive ? 'on' : 'off'}`}
          </button>
          {!isRecording ? (
            <button onClick={handleStartRecording} disabled={isAnalyzing} className="primary-action">
              <Mic className="w-5 h-5" /> Start session
            </button>
          ) : (
            <button onClick={handleStopRecording} className="stop-action">
              <Square className="w-5 h-5" /> Finish & analyze
            </button>
          )}
          {isAnalyzing && (
            <div className="analyzing-row">
              <p className="analyzing"><Sparkles className="w-4 h-4" /> Analyzing</p>
              <button
                type="button"
                className="secondary-button"
                onClick={() => analyzeAbortRef.current?.abort()}
              >
                Cancel
              </button>
            </div>
          )}
          {analyzeError && (
            <div className="no-speech" role="status">
              <AlertCircle className="w-4 h-4" />
              <span>{analyzeError}</span>
            </div>
          )}
          {noSpeech && (
            <div className="no-speech" role="status">
              <AlertCircle className="w-4 h-4" />
              <span>No speech detected. Nothing was analyzed — press start to try again.</span>
            </div>
          )}
          {warning && (
            <div className="no-speech" role="status">
              <AlertCircle className="w-4 h-4" />
              <span>{warning}</span>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
};
