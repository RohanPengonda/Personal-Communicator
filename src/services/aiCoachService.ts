import type {
  TrainingMode,
  CommunicationMetrics,
  SessionReplayMarker,
  WhyCoachingCard,
  SessionDelta,
  Session,
  WordTiming,
  InterviewTurnInput,
  InterviewTurnResult,
  InterviewStartResult
} from '../types';
import { API_BASE } from './api';
import { UNAUTHORIZED_EVENT } from './auth';

const REQUEST_TIMEOUT_MS = 45000;

export interface EvaluationInput {
  mode: TrainingMode;
  contextPrompt: string;
  targetAudience?: string;
  transcript: string;
  durationSeconds: number;
  wordTimings?: WordTiming[];
  previousAttemptSession?: Session | null;
}

export interface EvaluationResult {
  score: number;
  metrics: CommunicationMetrics;
  replays: SessionReplayMarker[];
  whyCoaching: WhyCoachingCard[];
  deltas?: SessionDelta;
  oneThingToPractice: string;
  source: 'AI' | 'MOCK';
}

function createRequestSignal(signal?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new DOMException('Request timed out', 'TimeoutError')), REQUEST_TIMEOUT_MS);

  const onAbort = () => {
    const reason = signal?.reason;
    controller.abort(reason instanceof DOMException ? reason : new DOMException('Request cancelled', 'AbortError'));
  };

  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
    }
  };
}

async function post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  let response: Response;
  const request = createRequestSignal(signal);
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: request.signal
    });
  } catch (error) {
    if (signal?.aborted) {
      throw new DOMException('Request cancelled', 'AbortError');
    }
    const message = error instanceof Error ? `${error.name} ${error.message}` : String(error);
    if (/timeout|timed out/i.test(message) || (error instanceof DOMException && error.name === 'TimeoutError')) {
      throw new Error('The AI request timed out. Try again, or check the AI provider in Settings.');
    }
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new Error('The AI request timed out. Try again, or check the AI provider in Settings.');
    }
    throw new Error(`Cannot reach the API server at ${API_BASE}. Start the server, then try again.`);
  } finally {
    request.cleanup();
  }

  if (response.status === 401) {
    window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
    throw new Error('Passcode required. Please unlock the app again.');
  }

  if (!response.ok) {
    let detail = '';
    try {
      const data = await response.json() as { error?: string };
      detail = data?.error || '';
    } catch {
      // Keep the HTTP status as the fallback message.
    }
    throw new Error(detail || `HTTP ${response.status}`);
  }

  return response.json() as Promise<T>;
}

export async function evaluateSession(input: EvaluationInput, signal?: AbortSignal): Promise<EvaluationResult> {
  // All evaluations go through the server so the same input always gets the
  // same scoring rules and source label. The server provides a labeled mock
  // for non-interview modes when AI is unavailable.
  return post<EvaluationResult>('/evaluate', input, signal);
}

export async function startInterview(
  input: {
    role: string;
    customQuestions: string[];
  },
  signal?: AbortSignal
): Promise<InterviewStartResult> {
  return post<InterviewStartResult>('/interview/start', input, signal);
}

export async function answerInterview(
  input: InterviewTurnInput,
  signal?: AbortSignal
): Promise<InterviewTurnResult> {
  return post<InterviewTurnResult>('/interview/turn', input, signal);
}

export async function generateConversationReply(
  transcript: string,
  history: { speaker: string; text: string }[],
  signal?: AbortSignal
): Promise<string> {
  const result = await post<{ reply: string }>('/conversation-reply', { transcript, history }, signal);
  return result.reply;
}
