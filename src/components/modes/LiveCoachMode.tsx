import React, { useState, useEffect, useRef, useCallback } from 'react';
import type { Session, TrainingMode, WordTiming } from '../../types';
import { SpeechTracker } from '../../services/speechService';
import { evaluateSession } from '../../services/aiCoachService';
import { SessionRecorder } from '../../services/recordingService';
import { api } from '../../services/api';
import { Video, Mic, Square, Sparkles, Activity, AlertCircle, Eye } from 'lucide-react';

interface LiveCoachModeProps {
  onSessionComplete: (session: Session) => void;
  previousAttemptSession?: Session | null;
}

export const LiveCoachMode: React.FC<LiveCoachModeProps> = ({
  onSessionComplete,
  previousAttemptSession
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
  const [noSpeech, setNoSpeech] = useState(false);
  const [warning, setWarning] = useState('');

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<SessionRecorder | null>(null);
  const speechTrackerRef = useRef<SpeechTracker | null>(null);
  const wordTimingsRef = useRef<WordTiming[]>([]);
  const timerRef = useRef<number | null>(null);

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

  // Initialize Camera MediaStream
  useEffect(() => {
    const video = videoRef.current;
    let cancelled = false;

    async function setupCamera() {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
        if (cancelled) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        streamRef.current = stream;
        if (video) {
          video.srcObject = stream;
        }
        setCameraActive(true);
      } catch (err) {
        if (!cancelled) console.warn('Camera access denied or unavailable:', err);
      }
    }
    void setupCamera();

    return () => {
      cancelled = true;
      stopTimer();
      void stopTracker();
      void stopRecorder();
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      if (video) video.srcObject = null;
    };
  }, [stopRecorder, stopTimer, stopTracker]);

  const handleStartRecording = async () => {
    setTranscript('');
    setInterimText('');
    setFillerCount(0);
    setPaceWpm(0);
    setTimerSeconds(0);
    setNoSpeech(false);
    setWarning('');
    wordTimingsRef.current = [];
    setIsRecording(true);

    if (streamRef.current) {
      const recorder = new SessionRecorder();
      if (recorder.start(streamRef.current)) recorderRef.current = recorder;
    }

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
      }
    });

    speechTrackerRef.current = tracker;

    try {
      await tracker.start(streamRef.current ?? undefined);
    } catch (error) {
      console.warn('Speech recognition start failed:', error);
      await stopTracker();
      await stopRecorder();
      setIsRecording(false);
      setWarning('Microphone could not be started. Check browser permissions and try again.');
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
    const sessionId = `sess-${crypto.randomUUID()}`;

    const finalTranscript = (transcript + ' ' + interimText).trim();
    const wordTimings: WordTiming[] = wordTimingsRef.current;

    if (!finalTranscript) {
      setNoSpeech(true);
      return;
    }

    setIsAnalyzing(true);

    const evalInput = {
      mode: 'LIVE_COACH' as TrainingMode,
      contextPrompt: 'Live Speech Coaching & Real-time Evaluation',
      targetAudience: 'General Audience',
      transcript: finalTranscript,
      durationSeconds: Math.max(10, timerSeconds),
      wordTimings,
      previousAttemptSession
    };

    const evalResult = await evaluateSession(evalInput);
    let mediaUrl: string | undefined;
    if (recording) {
      try {
        mediaUrl = await api.uploadRecording(sessionId, recording);
      } catch (error) {
        console.warn('Recording upload failed:', error);
        setWarning('The video could not be uploaded. The session will still be saved without it.');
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
      evaluationSource: evalResult.source,
      wordTimings
    };

    setIsAnalyzing(false);
    onSessionComplete(newSession);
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
          <p>Use your camera and microphone while the coach measures pace and clarity.</p>
        </div>
        <div className="timer-card">
          <span className={isRecording ? 'live-dot is-live' : 'live-dot'} />
          <strong>{formatTimer(timerSeconds)}</strong>
        </div>
      </header>

      <div className="live-grid">
        <div className="camera-card">
          <video ref={videoRef} autoPlay playsInline muted />
          {!cameraActive && (
            <div className="camera-empty">
              <Video className="w-8 h-8" />
              <strong>Camera not available</strong>
              <span>Allow camera and microphone access to begin.</span>
            </div>
          )}
          {isRecording && (
            <div className="live-metrics">
              <span><Activity className="w-4 h-4" /> {paceWpm || 140} WPM</span>
              {fillerCount > 0 && <span><AlertCircle className="w-4 h-4" /> {fillerCount} fillers</span>}
              <span><Eye className="w-4 h-4" /> Lens</span>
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
          {!isRecording ? (
            <button onClick={handleStartRecording} disabled={isAnalyzing} className="primary-action">
              <Mic className="w-5 h-5" /> Start session
            </button>
          ) : (
            <button onClick={handleStopRecording} className="stop-action">
              <Square className="w-5 h-5" /> Finish & analyze
            </button>
          )}
          {isAnalyzing && <p className="analyzing"><Sparkles className="w-4 h-4" /> Analyzing</p>}
          {noSpeech && (
            <div className="no-speech">
              <AlertCircle className="w-4 h-4" />
              <span>No speech detected. Nothing was analyzed — press start to try again.</span>
            </div>
          )}
          {warning && (
            <div className="no-speech">
              <AlertCircle className="w-4 h-4" />
              <span>{warning}</span>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
};
