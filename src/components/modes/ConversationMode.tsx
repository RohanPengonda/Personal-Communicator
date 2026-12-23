import React, { useEffect, useRef, useState } from 'react';
import type { SavedConversation, Session, TrainingMode, Utterance, WordTiming } from '../../types';
import { evaluateSession, generateConversationReply } from '../../services/aiCoachService';
import { api } from '../../services/api';
import { RecognitionTimingTracker } from '../../services/wordTimingService';
import { History, Mic, MicOff, Plus, Trash2 } from 'lucide-react';

interface Props {
  onSessionComplete: (session: Session) => void;
  previousAttemptSession?: Session | null;
  onDirtyChange?: (dirty: boolean) => void;
}

const createId = (prefix: string) => `${prefix}-${crypto.randomUUID()}`;
const now = () => Date.now();

const createInitialMessage = (): Utterance => ({
  id: 'welcome',
  speaker: 'AI',
  timestamp: new Date().toISOString(),
  text: 'Hello. What would you like to talk about today?'
});

export const ConversationMode: React.FC<Props> = ({ onSessionComplete, previousAttemptSession, onDirtyChange }) => {
  const [utterances, setUtterances] = useState<Utterance[]>(() => [createInitialMessage()]);
  const [liveTranscript, setLiveTranscript] = useState('');
  const [isThinking, setIsThinking] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [voiceEnabled, setVoiceEnabled] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const [conversations, setConversations] = useState<SavedConversation[]>([]);

  useEffect(() => {
    const hasUserTurn = utterances.some((u) => u.speaker === 'USER' && u.text.trim());
    const hasDraft = isListening || isThinking || liveTranscript.trim().length > 0 || hasUserTurn;
    onDirtyChange?.(hasDraft);
  }, [isListening, isThinking, liveTranscript, onDirtyChange, utterances]);

  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  const [conversationId, setConversationId] = useState(() => `conversation-${crypto.randomUUID()}`);
  const [showHistory, setShowHistory] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [voiceError, setVoiceError] = useState('');
  const [historyError, setHistoryError] = useState('');
  const [historyRefreshKey, setHistoryRefreshKey] = useState(0);
  const recognitionRef = useRef<any>(null);
  const utterancesRef = useRef<Utterance[]>(utterances);
  const voiceEnabledRef = useRef(false);
  const isThinkingRef = useRef(false);
  const isListeningRef = useRef(false);
  const speakingRef = useRef(false);
  const speechIdRef = useRef(0);
  const conversationVersionRef = useRef(0);
  const restartTimerRef = useRef<number | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const wordTimingsRef = useRef<WordTiming[]>([]);
  const conversationStartedAtRef = useRef(now());
  const replyAbortRef = useRef<AbortController | null>(null);
  const saveAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    api.getConversations({ signal: controller.signal })
      .then((items) => {
        if (active) setConversations(items);
      })
      .catch((error) => {
        if ((error as Error)?.name === 'AbortError') return;
        console.warn('Could not load conversations:', error);
        if (active) setHistoryError((error as Error).message || 'Could not load conversations. Try again.');
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [historyRefreshKey]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [utterances, isThinking]);

  useEffect(() => () => {
    conversationVersionRef.current += 1;
    speechIdRef.current += 1;
    if (restartTimerRef.current !== null) window.clearTimeout(restartTimerRef.current);
    restartTimerRef.current = null;
    recognitionRef.current?.stop();
    recognitionRef.current = null;
    isListeningRef.current = false;
    speakingRef.current = false;
    window.speechSynthesis?.cancel();
    replyAbortRef.current?.abort();
    saveAbortRef.current?.abort();
  }, []);

  const applyUtterances = (next: Utterance[]) => {
    utterancesRef.current = next;
    setUtterances(next);
  };

  const persistConversation = async (history: Utterance[]) => {
    const userMessage = history.find((item) => item.speaker === 'USER');
    const title = userMessage
      ? userMessage.text.slice(0, 48) + (userMessage.text.length > 48 ? '...' : '')
      : 'New conversation';
    const conversation: SavedConversation = {
      id: conversationId,
      title,
      updatedAt: new Date().toISOString(),
      utterances: history
    };

    try {
      await api.saveConversation(conversation);
      setSaveError('');
      setHistoryError('');
      setConversations((items) => [
        conversation,
        ...items.filter((item) => item.id !== conversation.id)
      ]);
    } catch (error) {
      console.warn('Conversation save failed:', error);
      setSaveError('This conversation could not be saved. It is still available until you leave this page.');
    }
  };

  const resumeListening = () => {
    speakingRef.current = false;
    setIsSpeaking(false);
    if (voiceEnabledRef.current && !isThinkingRef.current) void startListening();
  };

  const speak = (text: string) => {
    if (!voiceEnabledRef.current) return;
    if (!text.trim()) {
      resumeListening();
      return;
    }
    if (!('speechSynthesis' in window)) {
      setVoiceError('This browser cannot play spoken replies. You can still answer by voice.');
      resumeListening();
      return;
    }

    const speechId = speechIdRef.current + 1;
    speechIdRef.current = speechId;
    window.speechSynthesis.cancel();
    speakingRef.current = true;
    setIsSpeaking(true);

    const utterance = new SpeechSynthesisUtterance(text);
    utterance.rate = 1.05;
    utterance.pitch = 1;
    const finish = () => {
      if (speechIdRef.current !== speechId) return;
      resumeListening();
    };
    utterance.onend = finish;
    utterance.onerror = () => {
      if (speechIdRef.current !== speechId) return;
      setVoiceError('The coach reply could not be spoken. You can still answer by voice.');
      finish();
    };

    try {
      window.speechSynthesis.speak(utterance);
    } catch (error) {
      console.warn('Speech synthesis failed:', error);
      setVoiceError('The coach reply could not be spoken. You can still answer by voice.');
      finish();
    }
  };

  const sendMessage = async (text: string) => {
    const cleanText = text.trim();
    if (!cleanText || isThinkingRef.current) return;

    const version = conversationVersionRef.current;
    setVoiceError('');
    setLiveTranscript('');
    isThinkingRef.current = true;
    setIsThinking(true);
    replyAbortRef.current?.abort();

    const userUtterance: Utterance = {
      id: createId('u'),
      speaker: 'USER',
      timestamp: new Date().toISOString(),
      text: cleanText
    };
    const historyBeforeUser = utterancesRef.current.map(({ speaker, text }) => ({ speaker, text }));
    const withUser = [...utterancesRef.current, userUtterance];
    applyUtterances(withUser);

    const controller = new AbortController();
    replyAbortRef.current = controller;
    try {
      const reply = await generateConversationReply(cleanText, historyBeforeUser, controller.signal);
      if (conversationVersionRef.current !== version) return;
      const aiUtterance: Utterance = {
        id: createId('a'),
        speaker: 'AI',
        timestamp: new Date().toISOString(),
        text: reply
      };
      const withReply = [...withUser, aiUtterance];
      applyUtterances(withReply);
      // Start speaking as soon as the reply arrives; saving can finish in the
      // background without delaying the voice loop.
      speak(reply);
      void persistConversation(withReply);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      console.warn('Conversation reply failed:', error);
      setVoiceError('The coach could not reply. Check the server, then speak again.');
    } finally {
      if (replyAbortRef.current === controller) replyAbortRef.current = null;
      if (conversationVersionRef.current === version) {
        isThinkingRef.current = false;
        setIsThinking(false);
        if (voiceEnabledRef.current && !speakingRef.current) void startListening();
      }
    }
  };

  const clearRestart = () => {
    if (restartTimerRef.current !== null) window.clearTimeout(restartTimerRef.current);
    restartTimerRef.current = null;
  };

  const scheduleRestart = (version: number) => {
    clearRestart();
    restartTimerRef.current = window.setTimeout(() => {
      restartTimerRef.current = null;
      if (conversationVersionRef.current !== version) return;
      if (!voiceEnabledRef.current || isThinkingRef.current || speakingRef.current) return;
      void startListening();
    }, 400);
  };

  const startListening = async () => {
    if (
      !voiceEnabledRef.current ||
      isThinkingRef.current ||
      speakingRef.current ||
      isListeningRef.current
    ) return;

    clearRestart();
    const version = conversationVersionRef.current;

    const SpeechRecognition =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRecognition) {
      setVoiceEnabled(false);
      voiceEnabledRef.current = false;
      setVoiceError('Voice recognition is not supported in this browser. Try Chrome or Edge.');
      return;
    }

    setLiveTranscript('');
    recognitionRef.current?.stop();

    const recognition = new SpeechRecognition();
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.lang = 'en-US';
    const timingTracker = new RecognitionTimingTracker(
      (now() - conversationStartedAtRef.current) / 1000
    );
    let committed = false;
    isListeningRef.current = true;

    recognition.onstart = () => {
      isListeningRef.current = true;
      setIsListening(true);
      setVoiceError('');
    };
    recognition.onend = () => {
      if (recognitionRef.current !== recognition) return;
      recognitionRef.current = null;
      isListeningRef.current = false;
      setIsListening(false);
      // Chrome ends recognition on its own after a pause. Keep the mic live so
      // the user does not have to tap the button again mid-conversation.
      if (!committed) scheduleRestart(version);
    };
    recognition.onresult = (event: any) => {
      timingTracker.observe(event);
      let finalText = '';
      let interimText = '';
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        if (event.results[i].isFinal) finalText += event.results[i][0].transcript;
        else interimText += event.results[i][0].transcript;
      }
      setLiveTranscript((finalText || interimText).trim());
      if (finalText.trim() && !committed) {
        committed = true;
        wordTimingsRef.current = [...wordTimingsRef.current, ...timingTracker.getTimings()];
        recognition.stop();
        void sendMessage(finalText);
      }
    };
    recognition.onerror = (event: any) => {
      if (recognitionRef.current !== recognition) return;
      recognitionRef.current = null;
      isListeningRef.current = false;
      setIsListening(false);
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        setVoiceEnabled(false);
        voiceEnabledRef.current = false;
        setVoiceError('Microphone access was denied. Allow microphone access, then turn voice mode on again.');
        return;
      }
      if (event.error !== 'aborted' && event.error !== 'no-speech') {
        console.warn('Speech recognition error:', event.error);
        setVoiceError('Speech recognition stopped. Tap the mic to try again.');
      }
      if ((event.error === 'no-speech' || event.error === 'network') && !committed) {
        scheduleRestart(version);
      }
    };

    recognitionRef.current = recognition;
    try {
      recognition.start();
    } catch (error) {
      console.warn('Speech recognition start failed:', error);
      recognitionRef.current = null;
      isListeningRef.current = false;
      setIsListening(false);
      setVoiceError('Microphone could not start. Check browser permissions and try again.');
    }
  };

  const stopVoice = () => {
    clearRestart();
    speechIdRef.current += 1;
    recognitionRef.current?.stop();
    recognitionRef.current = null;
    isListeningRef.current = false;
    speakingRef.current = false;
    setIsListening(false);
    setIsSpeaking(false);
    setLiveTranscript('');
    window.speechSynthesis?.cancel();
  };

  const toggleVoice = () => {
    const next = !voiceEnabledRef.current;
    setVoiceEnabled(next);
    voiceEnabledRef.current = next;
    setVoiceError('');
    if (next) {
      void startListening();
    } else {
      stopVoice();
    }
  };

  const startNewConversation = () => {
    conversationVersionRef.current += 1;
    isThinkingRef.current = false;
    setIsThinking(false);
    stopVoice();
    setConversationId(`conversation-${crypto.randomUUID()}`);
    applyUtterances([createInitialMessage()]);
    setShowHistory(false);
    setVoiceError('');
    wordTimingsRef.current = [];
    conversationStartedAtRef.current = now();
    if (voiceEnabledRef.current) window.setTimeout(() => void startListening(), 250);
  };

  const loadConversation = (conversation: SavedConversation) => {
    conversationVersionRef.current += 1;
    isThinkingRef.current = false;
    setIsThinking(false);
    stopVoice();
    setConversationId(conversation.id);
    applyUtterances(conversation.utterances);
    setShowHistory(false);
    setVoiceError('');
    wordTimingsRef.current = [];
    if (voiceEnabledRef.current) window.setTimeout(() => void startListening(), 250);
  };

  const deleteConversation = async (conversationIdToDelete: string) => {
    try {
      await api.deleteConversation(conversationIdToDelete);
      setSaveError('');
      setHistoryError('');
      setConversations((items) => items.filter((item) => item.id !== conversationIdToDelete));
    } catch (error) {
      console.warn('Conversation delete failed:', error);
      setSaveError('That conversation could not be deleted. Try again.');
    }
  };

  const finishConversation = async () => {
    const current = utterancesRef.current;
    if (!current.some((item) => item.speaker === 'USER')) {
      setVoiceError('Speak at least one message before finishing the conversation.');
      return;
    }

    conversationVersionRef.current += 1;
    isThinkingRef.current = false;
    setIsThinking(false);
    stopVoice();
    setVoiceEnabled(false);
    voiceEnabledRef.current = false;
    setVoiceError('');
    setSaveError('');
    const fullTranscript = current.map((item) => `${item.speaker}: ${item.text}`).join('\n');
    const firstMessage = current[0];
    const startedAt = firstMessage ? new Date(firstMessage.timestamp).getTime() : now();
    const durationSeconds = Math.max(1, Math.round((now() - startedAt) / 1000));

    setIsSaving(true);
    const controller = new AbortController();
    saveAbortRef.current = controller;
    try {
      const result = await evaluateSession({
        mode: 'CONVERSATION' as TrainingMode,
        contextPrompt: 'Natural multi-turn conversation',
        transcript: fullTranscript,
        durationSeconds,
        wordTimings: wordTimingsRef.current,
        previousAttemptSession
      }, controller.signal);
      onSessionComplete({
        id: `sess-${crypto.randomUUID()}`,
        timestamp: new Date().toISOString(),
        mode: 'CONVERSATION',
        modeLabel: 'Conversation',
        durationSeconds,
        contextPrompt: 'Natural multi-turn conversation',
        transcript: fullTranscript,
        score: result.score,
        utterances: current,
        metrics: result.metrics,
        replays: result.replays,
        whyCoaching: result.whyCoaching,
        attemptNumber: previousAttemptSession ? previousAttemptSession.attemptNumber + 1 : 1,
        previousAttemptId: previousAttemptSession?.id,
        deltas: result.deltas,
        oneThingToPractice: result.oneThingToPractice,
        evaluationSource: result.source,
        wordTimings: wordTimingsRef.current
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      console.warn('Conversation evaluation failed:', error);
      setSaveError('This conversation could not be evaluated. Try again.');
    } finally {
      if (saveAbortRef.current === controller) saveAbortRef.current = null;
      setIsSaving(false);
    }
  };

  return (
    <div className="conversation-layout">
      {showHistory && (
        <aside className="conversation-history">
          <div className="history-header">
            <span>Recent conversations</span>
            <button onClick={startNewConversation} className="icon-button" title="New conversation">
              <Plus className="w-4 h-4" />
            </button>
          </div>
          <div className="history-list">
            {conversations.map((conversation) => (
              <div key={conversation.id} className="history-item">
                <button onClick={() => loadConversation(conversation)} className="history-load">
                  <strong>{conversation.title}</strong>
                  <span>{new Date(conversation.updatedAt).toLocaleDateString()}</span>
                </button>
                <button
                  onClick={() => void deleteConversation(conversation.id)}
                  className="history-delete"
                  title="Delete conversation"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            ))}
            {historyError && (
              <div className="interview-error" role="alert">
                <span>Could not load conversations: {historyError}</span>
                <button
                  onClick={() => {
                    setHistoryError('');
                    setHistoryRefreshKey((value) => value + 1);
                  }}
                  className="link-button"
                >
                  Retry
                </button>
              </div>
            )}
            {!historyError && conversations.length === 0 && (
              <p className="history-empty">Saved conversations will appear here.</p>
            )}
          </div>
        </aside>
      )}

      <section className="conversation-panel">
        <div className="conversation-header">
          <div>
            <p className="eyebrow">Conversation</p>
            <h1>Talk it through</h1>
          </div>
          <div className="conversation-actions">
            <button onClick={() => setShowHistory((value) => !value)} className="secondary-button">
              <History className="w-4 h-4" />
              <span>History</span>
            </button>
            <button onClick={finishConversation} className="secondary-button">
              Finish
            </button>
          </div>
        </div>

        {voiceError && (
          <div className="interview-error conversation-error" role="alert">{voiceError}</div>
        )}
        {saveError && (
          <div className="interview-error conversation-error" role="alert">{saveError}</div>
        )}

        <div className="chat-scroll">
          {utterances.map((utterance) => (
            <div key={utterance.id} className={`chat-row ${utterance.speaker === 'USER' ? 'chat-user' : 'chat-ai'}`}>
              <div className="chat-avatar">
                {utterance.speaker === 'USER' ? 'You' : 'Coach'}
              </div>
              <div className="chat-bubble">{utterance.text}</div>
            </div>
          ))}
          {liveTranscript && (
            <div className="chat-row chat-user chat-interim" aria-hidden="true">
              <div className="chat-avatar">You</div>
              <div className="chat-bubble">{liveTranscript}</div>
            </div>
          )}
          {isThinking && (
            <div className="chat-row chat-ai">
              <div className="chat-avatar">Coach</div>
              <div className="typing-bubble"><i /><i /><i /></div>
            </div>
          )}
          <div ref={bottomRef} />
        </div>

        <div className="composer voice-composer">
          <button
            onClick={toggleVoice}
            className={`voice-button ${voiceEnabled ? 'voice-active' : ''}`}
            title={voiceEnabled ? 'Turn voice mode off' : 'Turn voice mode on'}
            aria-pressed={voiceEnabled}
            aria-label={voiceEnabled ? 'Turn voice mode off' : 'Turn voice mode on'}
          >
            {voiceEnabled ? <MicOff className="w-5 h-5" /> : <Mic className="w-5 h-5" />}
          </button>
          <div className="voice-status" role="status" aria-live="polite">
            {isThinking
              ? 'Coach is thinking...'
              : isSaving
                ? 'Analyzing conversation...'
                : isSpeaking
                  ? 'Coach is speaking...'
                  : isListening
                    ? 'Listening. Speak now.'
                    : voiceEnabled
                      ? 'Voice mode is on. Tap the mic to stop.'
                      : 'Voice mode is off. Tap the mic and allow microphone access to speak.'}
          </div>
          {isThinking && (
            <button className="secondary-button" onClick={() => replyAbortRef.current?.abort()}>
              Cancel
            </button>
          )}
          <button className="secondary-button" onClick={() => void finishConversation()} disabled={isSaving}>
            {isSaving ? 'Analyzing...' : 'End conversation'}
          </button>
          {isSaving && (
            <button className="secondary-button" onClick={() => saveAbortRef.current?.abort()}>
              Cancel
            </button>
          )}
        </div>
      </section>
    </div>
  );
};
