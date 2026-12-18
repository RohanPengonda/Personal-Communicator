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

const DEFAULT_TIMEOUT_MS = Math.max(1000, Number(import.meta.env.VITE_API_TIMEOUT_MS) || 15000);
const UPLOAD_TIMEOUT_MS = Math.max(DEFAULT_TIMEOUT_MS, Number(import.meta.env.VITE_UPLOAD_TIMEOUT_MS) || 30000);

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

function createRequestSignal(signal?: AbortSignal | null, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => {
    controller.abort(new DOMException('Request timed out', 'TimeoutError'));
  }, timeoutMs);
  const onAbort = () => {
    controller.abort(signal?.reason ?? new DOMException('Request cancelled', 'AbortError'));
  };

  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });

  return {
    signal: controller.signal,
    cleanup: () => {
      window.clearTimeout(timeoutId);
      signal?.removeEventListener('abort', onAbort);
    }
  };
}

function isTimeout(signal: AbortSignal): boolean {
  return (signal.reason as DOMException | undefined)?.name === 'TimeoutError';
}

async function fetchWithTimeout(
  url: string,
  options: RequestInit = {},
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<Response> {
  const timed = createRequestSignal(options.signal, timeoutMs);
  try {
    return await fetch(url, { ...options, signal: timed.signal });
  } catch (error) {
    // A caller abort (for example a stale search) must keep its AbortError so
    // components can ignore it instead of showing a misleading failure.
    if (options.signal?.aborted) throw error;
    if (isTimeout(timed.signal)) {
      throw new ApiError(
        `The request timed out after ${Math.round(timeoutMs / 1000)}s. Check that the server is running, then try again.`
      );
    }
    throw new ApiError(`Cannot reach the API server at ${API_BASE}. Start the server, then try again.`);
  } finally {
    timed.cleanup();
  }
}

async function request<T>(path: string, options?: RequestInit, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
  const response = await fetchWithTimeout(`${API_BASE}${path}`, {
    ...options,
    credentials: 'include',
    headers: { ...options?.headers }
  }, timeoutMs);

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
    request<{ enabled: boolean; authenticated: boolean }>('/auth-status'),

  login: async (passcode: string) => {
    const response = await fetchWithTimeout(`${API_BASE}/auth/login`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode })
    });
    if (!response.ok) {
      throw new ApiError(await readError(response) || 'Could not unlock the app.', response.status);
    }
    await response.json();
  },

  logout: async () => {
    try {
      await fetchWithTimeout(`${API_BASE}/auth/logout`, { method: 'POST', credentials: 'include' });
    } catch {
      // Locking the UI is still useful even if the server is unreachable.
    }
  },

  getSessions: (query: SessionQuery = {}, options?: { signal?: AbortSignal }) =>
    request<SessionPage>(`/sessions${buildQuery(query)}`, { signal: options?.signal }),

  getSession: (id: string) =>
    request<Session>(`/sessions/${encodeURIComponent(id)}`),

  getLatestSessions: () =>
    request<Partial<Record<TrainingMode, Session>>>('/sessions/latest'),

  getProgressStats: (options?: { signal?: AbortSignal }) =>
    request<ProgressStats>('/sessions/stats', { signal: options?.signal }),

  uploadRecording: async (sessionId: string, blob: Blob) => {
    const result = await request<{ success: boolean; url: string }>(
      `/recordings/${encodeURIComponent(sessionId)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': blob.type || 'video/webm' },
        body: blob
      },
      UPLOAD_TIMEOUT_MS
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
    request<{ bytes: number; count: number; retentionDays: number }>(
      '/storage',
      { signal: options?.signal }
    ),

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

  getConversations: (options?: { signal?: AbortSignal }) =>
    request<SavedConversation[]>('/conversations', { signal: options?.signal }),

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
