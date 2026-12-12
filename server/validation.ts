import type {
  CommunicationMetrics,
  EvaluationSource,
  InterviewQa,
  InterviewTurnInput,
  InterviewVerdict,
  MarkerType,
  SavedConversation,
  Session,
  SessionDelta,
  SessionReplayMarker,
  TrainingMode,
  Utterance,
  WebSource,
  WhyCoachingCard,
  WordTiming
} from '../src/types/index.ts';

const ID_PATTERN = /^[a-zA-Z0-9_-]+$/;
const MODES = new Set<TrainingMode>(['LIVE_COACH', 'CONVERSATION', 'INTERVIEW']);
const MARKER_TYPES = new Set<MarkerType>([
  'STRONG_OPENING',
  'FILLER_SPIKE',
  'LOST_CLARITY',
  'EXCELLENT_ANALOGY',
  'MISSED_WIT',
  'STRONG_ENDING'
]);
const VERDICTS = new Set<InterviewVerdict>(['strong', 'partial', 'weak']);
const SOURCES = new Set<EvaluationSource>(['AI', 'MOCK']);
const MEDIA_KINDS = new Set<NonNullable<Session['mediaKind']>>(['video', 'audio']);
const SPEAKERS = new Set<Utterance['speaker']>(['USER', 'AI']);

const LIMITS = {
  id: 128,
  label: 200,
  shortText: 2_000,
  text: 100_000,
  transcript: 500_000,
  prompt: 20_000,
  url: 2_048,
  utterances: 500,
  replays: 200,
  cards: 100,
  wordTimings: 10_000,
  interviewQa: 200,
  webSources: 50
};

export class ValidationError extends Error {
  readonly status = 400;

  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

function fail(message: string): never {
  throw new ValidationError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isValidId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= LIMITS.id && ID_PATTERN.test(value);
}

export function requireId(value: unknown, label: string): string {
  if (!isValidId(value)) {
    fail(`${label} must contain only letters, numbers, underscores, and hyphens`);
  }
  return value;
}

export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

function requiredString(
  source: Record<string, unknown>,
  key: string,
  label: string,
  max: number,
  allowEmpty = true
): string {
  const value = source[key];
  if (typeof value !== 'string') fail(`${label} must be a string`);
  if (!allowEmpty && !value.trim()) fail(`${label} is required`);
  if (value.length > max) fail(`${label} is too long`);
  return value;
}

function optionalString(
  source: Record<string, unknown>,
  key: string,
  label: string,
  max: number
): string | undefined {
  const value = source[key];
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') fail(`${label} must be a string`);
  if (value.length > max) fail(`${label} is too long`);
  return value;
}

function finiteNumber(
  value: unknown,
  label: string,
  min = -Number.MAX_VALUE,
  max = Number.MAX_VALUE,
  integer = false
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${label} must be a number`);
  if (value < min || value > max) fail(`${label} is outside the allowed range`);
  if (integer && !Number.isInteger(value)) fail(`${label} must be a whole number`);
  return value;
}

function numberField(
  source: Record<string, unknown>,
  key: string,
  label: string,
  fallback: number,
  min = -Number.MAX_VALUE,
  max = Number.MAX_VALUE
): number {
  const value = source[key];
  if (value === undefined || value === null) return fallback;
  return finiteNumber(value, label, min, max);
}

function arrayField(
  source: Record<string, unknown>,
  key: string,
  label: string,
  max: number
): unknown[] {
  const value = source[key];
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail(`${label} must be an array`);
  if (value.length > max) fail(`${label} contains too many items`);
  return value;
}

function requireTimestamp(source: Record<string, unknown>, key: string, label: string): string {
  const value = requiredString(source, key, label, 64, false);
  if (!Number.isFinite(Date.parse(value))) fail(`${label} must be a valid date`);
  return value;
}

function optionalId(source: Record<string, unknown>, key: string, label: string): string | undefined {
  const value = source[key];
  if (value === undefined || value === null || value === '') return undefined;
  return requireId(value, label);
}

function validateMetrics(value: unknown): CommunicationMetrics {
  const source = isRecord(value) ? value : {};
  const score = (key: keyof CommunicationMetrics) =>
    numberField(source, key, `Metric ${key}`, 0, 0, 10);

  return {
    overall: score('overall'),
    storytelling: score('storytelling'),
    clarity: score('clarity'),
    engagement: score('engagement'),
    confidence: score('confidence'),
    wit: score('wit'),
    spontaneity: score('spontaneity'),
    conciseness: score('conciseness'),
    structure: score('structure'),
    audienceAdaptation: score('audienceAdaptation'),
    explanationQuality: score('explanationQuality'),
    fillerWordsCount: numberField(source, 'fillerWordsCount', 'Metric fillerWordsCount', 0, 0, 100_000),
    speakingPaceWPM: numberField(source, 'speakingPaceWPM', 'Metric speakingPaceWPM', 0, 0, 1_000),
    responseRelevance: score('responseRelevance')
  };
}

function validateUtterances(value: unknown): Utterance[] {
  return arrayField({ utterances: value }, 'utterances', 'Utterances', LIMITS.utterances)
    .map((entry, index) => {
      if (!isRecord(entry)) fail(`Utterance ${index + 1} must be an object`);
      const speaker = entry.speaker;
      if (!SPEAKERS.has(speaker as Utterance['speaker'])) {
        fail(`Utterance ${index + 1} has an invalid speaker`);
      }
      const metricsRaw = isRecord(entry.metrics) ? entry.metrics : {};
      const metrics: Utterance['metrics'] = {};
      if (metricsRaw.paceWPM !== undefined) {
        metrics.paceWPM = finiteNumber(metricsRaw.paceWPM, `Utterance ${index + 1} pace`, 0, 1_000);
      }
      if (metricsRaw.fillerCount !== undefined) {
        metrics.fillerCount = finiteNumber(metricsRaw.fillerCount, `Utterance ${index + 1} fillers`, 0, 100_000);
      }
      if (metricsRaw.clarityScore !== undefined) {
        metrics.clarityScore = finiteNumber(metricsRaw.clarityScore, `Utterance ${index + 1} clarity`, 0, 10);
      }
      return {
        id: requireId(entry.id, `Utterance ${index + 1} id`),
        speaker: speaker as Utterance['speaker'],
        // Utterance timestamps are display labels such as "00:12", not dates.
        timestamp: requiredString(entry, 'timestamp', `Utterance ${index + 1} timestamp`, 64, false),
        text: requiredString(entry, 'text', `Utterance ${index + 1} text`, LIMITS.text),
        ...(Object.keys(metrics).length ? { metrics } : {})
      };
    });
}

function validateReplays(value: unknown): SessionReplayMarker[] {
  return arrayField({ replays: value }, 'replays', 'Replay markers', LIMITS.replays)
    .map((entry, index) => {
      if (!isRecord(entry)) fail(`Replay marker ${index + 1} must be an object`);
      const type = entry.type;
      if (!MARKER_TYPES.has(type as MarkerType)) fail(`Replay marker ${index + 1} has an invalid type`);
      return {
        id: requireId(entry.id, `Replay marker ${index + 1} id`),
        timestampSeconds: finiteNumber(entry.timestampSeconds, `Replay marker ${index + 1} time`, 0, 86_400),
        label: requiredString(entry, 'label', `Replay marker ${index + 1} label`, LIMITS.label),
        type: type as MarkerType,
        textSnippet: requiredString(entry, 'textSnippet', `Replay marker ${index + 1} snippet`, LIMITS.shortText),
        advice: requiredString(entry, 'advice', `Replay marker ${index + 1} advice`, LIMITS.shortText),
        ...(entry.scoreImpact === undefined || entry.scoreImpact === null || entry.scoreImpact === ''
          ? {}
          : { scoreImpact: requiredString(entry, 'scoreImpact', `Replay marker ${index + 1} impact`, LIMITS.label) })
      };
    });
}

function validateCoaching(value: unknown): WhyCoachingCard[] {
  return arrayField({ whyCoaching: value }, 'whyCoaching', 'Coaching cards', LIMITS.cards)
    .map((entry, index) => {
      if (!isRecord(entry)) fail(`Coaching card ${index + 1} must be an object`);
      if (entry.category !== 'COMMUNICATION') fail(`Coaching card ${index + 1} has an invalid category`);
      return {
        id: requireId(entry.id, `Coaching card ${index + 1} id`),
        category: 'COMMUNICATION' as const,
        observation: requiredString(entry, 'observation', `Coaching card ${index + 1} observation`, LIMITS.shortText),
        impact: requiredString(entry, 'impact', `Coaching card ${index + 1} impact`, LIMITS.shortText),
        principle: requiredString(entry, 'principle', `Coaching card ${index + 1} principle`, LIMITS.shortText),
        exemplarReframing: requiredString(entry, 'exemplarReframing', `Coaching card ${index + 1} reframing`, LIMITS.shortText)
      };
    });
}

function validateDeltas(value: unknown): SessionDelta | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) fail('Deltas must be an object');

  const field = (key: keyof SessionDelta): number | null => {
    const raw = value[key];
    if (raw === undefined || raw === null) return null;
    return finiteNumber(raw, `Delta ${key}`, -1_000, 1_000);
  };
  return {
    overallChangePct: field('overallChangePct'),
    hookStrengthChangePct: field('hookStrengthChangePct'),
    clarityChangePct: field('clarityChangePct'),
    fillerReductionPct: field('fillerReductionPct'),
    emotionalDetailChangePct: field('emotionalDetailChangePct'),
    endingImpactChangePct: field('endingImpactChangePct')
  };
}

function validateWordTimings(value: unknown): WordTiming[] | undefined {
  if (value === undefined || value === null) return undefined;
  return arrayField({ wordTimings: value }, 'wordTimings', 'Word timings', LIMITS.wordTimings)
    .map((entry, index) => {
      if (!isRecord(entry)) fail(`Word timing ${index + 1} must be an object`);
      const start = finiteNumber(entry.start, `Word timing ${index + 1} start`, 0, 86_400);
      const end = finiteNumber(entry.end, `Word timing ${index + 1} end`, start, 86_400);
      return {
        word: requiredString(entry, 'word', `Word timing ${index + 1} word`, LIMITS.label),
        start,
        end
      };
    });
}

function validateWebSources(value: unknown): WebSource[] {
  return arrayField({ sources: value }, 'sources', 'Sources', LIMITS.webSources)
    .map((entry, index) => {
      if (!isRecord(entry)) fail(`Source ${index + 1} must be an object`);
      const uri = requiredString(entry, 'uri', `Source ${index + 1} URI`, LIMITS.url, false);
      if (!/^https?:\/\//i.test(uri)) fail(`Source ${index + 1} URI must be http or https`);
      return {
        title: requiredString(entry, 'title', `Source ${index + 1} title`, LIMITS.label),
        uri
      };
    });
}

function validateInterviewQa(value: unknown): InterviewQa[] | undefined {
  if (value === undefined || value === null) return undefined;
  return arrayField({ interviewQa: value }, 'interviewQa', 'Interview Q&A', LIMITS.interviewQa)
    .map((entry, index) => {
      if (!isRecord(entry)) fail(`Interview Q&A ${index + 1} must be an object`);
      const verdict = entry.verdict;
      if (!VERDICTS.has(verdict as InterviewVerdict)) fail(`Interview Q&A ${index + 1} has an invalid verdict`);
      return {
        question: requiredString(entry, 'question', `Interview Q&A ${index + 1} question`, LIMITS.text),
        answer: requiredString(entry, 'answer', `Interview Q&A ${index + 1} answer`, LIMITS.text),
        feedback: requiredString(entry, 'feedback', `Interview Q&A ${index + 1} feedback`, LIMITS.text),
        verdict: verdict as InterviewVerdict,
        modelAnswer: requiredString(entry, 'modelAnswer', `Interview Q&A ${index + 1} model answer`, LIMITS.text),
        score: finiteNumber(entry.score, `Interview Q&A ${index + 1} score`, 0, 10),
        sources: validateWebSources(entry.sources)
      };
    });
}

function validateMediaUrl(value: unknown): string | undefined {
  const url = optionalString({ mediaUrl: value }, 'mediaUrl', 'Media URL', LIMITS.url);
  if (url && !/^https?:\/\//i.test(url) && !url.startsWith('/recordings/')) {
    fail('Media URL must be an http(s) URL or a /recordings/ path');
  }
  return url;
}

function validateMediaKind(value: unknown): Session['mediaKind'] {
  if (value === undefined || value === null) return undefined;
  if (!MEDIA_KINDS.has(value as NonNullable<Session['mediaKind']>)) {
    fail('Media kind must be "video" or "audio"');
  }
  return value as NonNullable<Session['mediaKind']>;
}

export function validateSessionPayload(value: unknown): Session {
  if (!isRecord(value)) fail('Session payload must be an object');

  const mode = value.mode;
  if (!MODES.has(mode as TrainingMode)) fail('Session mode is invalid');
  const evaluationSource = value.evaluationSource;
  if (evaluationSource !== undefined && evaluationSource !== null && !SOURCES.has(evaluationSource as EvaluationSource)) {
    fail('Session evaluation source is invalid');
  }

  return {
    id: requireId(value.id, 'Session id'),
    timestamp: requireTimestamp(value, 'timestamp', 'Session timestamp'),
    mode: mode as TrainingMode,
    modeLabel: requiredString(value, 'modeLabel', 'Session mode label', LIMITS.label, false),
    durationSeconds: finiteNumber(value.durationSeconds, 'Session duration', 0, 86_400),
    contextPrompt: requiredString(value, 'contextPrompt', 'Session prompt', LIMITS.prompt),
    targetAudience: optionalString(value, 'targetAudience', 'Session audience', LIMITS.label),
    utterances: validateUtterances(value.utterances),
    transcript: requiredString(value, 'transcript', 'Session transcript', LIMITS.transcript),
    score: finiteNumber(value.score, 'Session score', 0, 10),
    metrics: validateMetrics(value.metrics),
    replays: validateReplays(value.replays),
    whyCoaching: validateCoaching(value.whyCoaching),
    attemptNumber: value.attemptNumber === undefined || value.attemptNumber === null
      ? 1
      : finiteNumber(value.attemptNumber, 'Attempt number', 1, 10_000, true),
    previousAttemptId: optionalId(value, 'previousAttemptId', 'Previous attempt id'),
    deltas: validateDeltas(value.deltas),
    oneThingToPractice: requiredString(value, 'oneThingToPractice', 'One thing to practice', LIMITS.prompt),
    mediaUrl: validateMediaUrl(value.mediaUrl),
    mediaKind: validateMediaKind(value.mediaKind),
    evaluationSource: evaluationSource == null ? undefined : evaluationSource as EvaluationSource,
    wordTimings: validateWordTimings(value.wordTimings),
    interviewQa: validateInterviewQa(value.interviewQa)
  };
}

export function validateConversationPayload(value: unknown): SavedConversation {
  if (!isRecord(value)) fail('Conversation payload must be an object');
  return {
    id: requireId(value.id, 'Conversation id'),
    title: requiredString(value, 'title', 'Conversation title', LIMITS.label, false),
    updatedAt: requireTimestamp(value, 'updatedAt', 'Conversation timestamp'),
    utterances: validateUtterances(value.utterances)
  };
}

function validateChatHistory(
  value: unknown,
  label: string
): { speaker: Utterance['speaker']; text: string }[] {
  return arrayField({ history: value }, 'history', label, LIMITS.utterances)
    .map((entry, index) => {
      if (!isRecord(entry)) fail(`${label} item ${index + 1} must be an object`);
      const speaker = entry.speaker;
      if (!SPEAKERS.has(speaker as Utterance['speaker'])) {
        fail(`${label} item ${index + 1} has an invalid speaker`);
      }
      return {
        speaker: speaker as Utterance['speaker'],
        text: requiredString(entry, 'text', `${label} item ${index + 1} text`, LIMITS.text)
      };
    });
}

function validateStringList(
  value: unknown,
  label: string,
  itemMax: number,
  maxItems: number
): string[] {
  return arrayField({ items: value }, 'items', label, maxItems)
    .map((entry, index) => {
      if (typeof entry !== 'string') fail(`${label} item ${index + 1} must be a string`);
      if (entry.length > itemMax) fail(`${label} item ${index + 1} is too long`);
      return entry;
    });
}

function validatePreviousSession(value: unknown): Session | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!isRecord(value)) fail('Previous attempt must be an object');
  // Only the metrics are read (the client sends a full saved session), so keep
  // this tolerant of older stored session shapes.
  return { ...value, metrics: validateMetrics(value.metrics) } as unknown as Session;
}

export interface EvaluationRequest {
  mode: TrainingMode;
  contextPrompt: string;
  targetAudience?: string;
  transcript: string;
  durationSeconds: number;
  wordTimings?: WordTiming[];
  previousAttemptSession?: Session | null;
}

export function validateEvaluationPayload(value: unknown): EvaluationRequest {
  if (!isRecord(value)) fail('Evaluation payload must be an object');
  const mode = value.mode;
  if (!MODES.has(mode as TrainingMode)) fail('Evaluation mode is invalid');

  return {
    mode: mode as TrainingMode,
    contextPrompt: requiredString(value, 'contextPrompt', 'Evaluation context', LIMITS.prompt),
    targetAudience: optionalString(value, 'targetAudience', 'Evaluation audience', LIMITS.label),
    transcript: requiredString(value, 'transcript', 'Evaluation transcript', LIMITS.transcript, false),
    durationSeconds: finiteNumber(value.durationSeconds, 'Evaluation duration', 0, 86_400),
    wordTimings: validateWordTimings(value.wordTimings),
    previousAttemptSession: validatePreviousSession(value.previousAttemptSession)
  };
}

export interface ConversationReplyRequest {
  transcript: string;
  history: { speaker: Utterance['speaker']; text: string }[];
}

export function validateConversationReplyPayload(value: unknown): ConversationReplyRequest {
  if (!isRecord(value)) fail('Conversation reply payload must be an object');
  return {
    transcript: requiredString(value, 'transcript', 'Conversation transcript', LIMITS.transcript, false),
    history: validateChatHistory(value.history, 'Conversation history')
  };
}

export interface InterviewStartRequest {
  role: string;
  customQuestions: string[];
}

export function validateInterviewStartPayload(value: unknown): InterviewStartRequest {
  if (!isRecord(value)) fail('Interview start payload must be an object');
  return {
    role: requiredString(value, 'role', 'Interview role', LIMITS.label, false),
    customQuestions: validateStringList(value.customQuestions, 'Custom questions', LIMITS.shortText, LIMITS.interviewQa)
  };
}

export function validateInterviewTurnPayload(value: unknown): InterviewTurnInput {
  if (!isRecord(value)) fail('Interview turn payload must be an object');
  const isFollowUp = value.isFollowUp;
  if (isFollowUp !== undefined && isFollowUp !== null && typeof isFollowUp !== 'boolean') {
    fail('isFollowUp must be true or false');
  }

  return {
    role: requiredString(value, 'role', 'Interview role', LIMITS.label, false),
    question: requiredString(value, 'question', 'Interview question', LIMITS.shortText, false),
    answer: requiredString(value, 'answer', 'Interview answer', LIMITS.text, false),
    history: validateChatHistory(value.history, 'Interview history'),
    customQuestions: validateStringList(value.customQuestions, 'Custom questions', LIMITS.shortText, LIMITS.interviewQa),
    askedQuestions: validateStringList(value.askedQuestions, 'Asked questions', LIMITS.shortText, LIMITS.interviewQa),
    isFollowUp: isFollowUp === true
  };
}
