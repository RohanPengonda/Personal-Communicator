import type {
  SavedConversation,
  Session,
  SessionPage,
  SessionQuery,
  ProgressStats,
  TrainingMode
} from '../types';
import { UNAUTHORIZED_EVENT } from './auth';

// In dev the Vite page runs on :5173 and the API on :3001, so use an absolute
// URL. In a production build the Express server serves the page itself, so a
// relative /api path works on any host/port without recompiling.
export const API_BASE =
  import.meta.env.VITE_API_URL ||
  (import.meta.env.DEV ? 'http://localhost:3001/api' : '/api');

// Stored recording URLs are host-independent paths (/recordings/<name>). In
// dev the page and API are on different ports, so resolve them against the API
// origin; in production API_BASE is relative and this stays same-origin.
export function resolveMediaUrl(url?: string): string | undefined {
  if (!url) return undefined;
  if (!url.startsWith('/')) return url;
  const origin = API_BASE.replace(/\/api\/?$/, '');
  return `${origin}${url}`;
}

const EMPTY_PAGE: SessionPage = { items: [], total: 0, page: 1, pageSize: 10, pageCount: 1 };
const emptyBySource = () => ({ AI: { count: 0, average: 0, best: 0 }, MOCK: { count: 0, average: 0, best: 0 } });
const EMPTY_STATS: ProgressStats = {
  summary: {
    total: 0,
    average: 0,
    best: 0,
    recent: 0,
    bySource: emptyBySource(),
    unlabeled: 0
  },
  trend: [],
  averages: {},
  averagesBySource: { AI: {}, MOCK: {} },
  comparisons: []
};

export class ApiError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function readError(response: Response): Promise<string> {
  try {
    const data = await response.json() as { error?: string };
    return data?.error || '';
  } catch {
    return '';
  }
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...options,
      credentials: 'include',
      headers: { ...options?.headers }
    });
  } catch (error) {
    // Let callers distinguish a real network failure from a deliberately
    // cancelled/stale request.
    if ((error as Error)?.name === 'AbortError') throw error;
    throw new ApiError(`Cannot reach the API server at ${API_BASE}. Start the server, then try again.`);
  }

  if (response.status === 401) {
    window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
    throw new ApiError('Passcode required. Unlock the app again.', 401);
  }
  if (!response.ok) {
    throw new ApiError(await readError(response) || `HTTP ${response.status}`, response.status);
  }
  try {
    return await response.json() as T;
  } catch {
    throw new ApiError('The server returned an invalid response.');
  }
}

// Read-only calls keep the old tolerant behavior so the UI can render with
// empty defaults when the API is unavailable. Mutations use request() directly
// so failures surface instead of looking like successful saves.
async function requestSafe<T>(path: string, options?: RequestInit): Promise<T | null> {
  try {
    return await request<T>(path, options);
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') throw error;
    console.warn(`API request failed: ${path}`, error);
    return null;
  }
}

function buildQuery(query: SessionQuery): string {
  const params = new URLSearchParams();
  Object.entries(query).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') {
      params.set(key, String(value));
    }
  });
  const result = params.toString();
  return result ? `?${result}` : '';
}

export const api = {
  getAuthStatus: () =>
    requestSafe<{ enabled: boolean; authenticated: boolean }>('/auth-status')
      .then((status) => status ?? { enabled: false, authenticated: true }),

  login: async (passcode: string) => {
    let response: Response;
    try {
      response = await fetch(`${API_BASE}/auth/login`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode })
      });
    } catch {
      throw new ApiError('Cannot reach the API server. Start the server, then try again.');
    }
    if (!response.ok) {
      throw new ApiError(await readError(response) || 'Could not unlock the app.', response.status);
    }
    await response.json();
  },

  logout: async () => {
    try {
      await fetch(`${API_BASE}/auth/logout`, { method: 'POST', credentials: 'include' });
    } catch {
      // Locking the UI is still useful even if the server is unreachable.
    }
  },

  getSessions: (query: SessionQuery = {}, options?: { signal?: AbortSignal }) =>
    requestSafe<SessionPage>(`/sessions${buildQuery(query)}`, { signal: options?.signal })
      .then((page) => page ?? EMPTY_PAGE),

  getSession: (id: string) =>
    requestSafe<Session>(`/sessions/${encodeURIComponent(id)}`),

  getLatestSessions: () =>
    requestSafe<Partial<Record<TrainingMode, Session>>>('/sessions/latest').then((result) => result ?? {}),

  getProgressStats: () =>
    requestSafe<ProgressStats>('/sessions/stats').then((stats) => stats ?? EMPTY_STATS),

  uploadRecording: async (sessionId: string, blob: Blob) => {
    const result = await request<{ success: boolean; url: string }>(
      `/recordings/${encodeURIComponent(sessionId)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': blob.type || 'video/webm' },
        body: blob
      }
    );
    return result.url;
  },

  deleteSession: async (sessionId: string) => {
    await request(`/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
  },

  deleteSessions: async (sessionIds: string[]) => {
    const result = await request<{ success: boolean; deleted: number }>('/sessions/delete-bulk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: sessionIds })
    });
    return result.deleted;
  },

  getStorage: (options?: { signal?: AbortSignal }) =>
    requestSafe<{ bytes: number; count: number; retentionDays: number }>(
      '/storage',
      { signal: options?.signal }
    ).then((info) => info ?? { bytes: 0, count: 0, retentionDays: 0 }),

  cleanupRecordings: async () => {
    const result = await request<{ success: boolean; removed: number }>('/recordings/cleanup', {
      method: 'POST'
    });
    return result.removed;
  },

  saveSession: async (session: Session) => {
    await request('/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(session)
    });
  },

  getConversations: () =>
    requestSafe<SavedConversation[]>('/conversations').then((conversations) => conversations ?? []),

  saveConversation: async (conversation: SavedConversation) => {
    await request('/conversations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(conversation)
    });
  },

  deleteConversation: async (conversationId: string) => {
    await request(`/conversations/${encodeURIComponent(conversationId)}`, { method: 'DELETE' });
  }
};
