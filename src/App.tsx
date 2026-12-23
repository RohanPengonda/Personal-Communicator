import React, { useEffect, useState } from 'react';
import type { Session, TrainingMode } from './types';
import { AlertCircle } from 'lucide-react';
import { Navbar, type ActiveTab } from './components/layout/Navbar';
import { PasscodeGate } from './components/layout/PasscodeGate';
import { ModesHub } from './components/modes/ModesHub';
import { SessionComplete } from './components/session/SessionComplete';
import { SessionHistory } from './components/session/SessionHistory';
import { ProgressDashboard } from './components/session/ProgressDashboard';
import { api } from './services/api';
import { UNAUTHORIZED_EVENT } from './services/auth';

const EMPTY_DIRTY_MODES: Record<TrainingMode, boolean> = {
  LIVE_COACH: false,
  CONVERSATION: false,
  INTERVIEW: false
};

export const App: React.FC = () => {
  const [activeTab, setActiveTab] = useState<ActiveTab>('LIVE_COACH');
  const [completedSession, setCompletedSession] = useState<Session | null>(null);
  const [activeMode, setActiveMode] = useState<TrainingMode | null>('LIVE_COACH');
  const [lastSessions, setLastSessions] = useState<Partial<Record<TrainingMode, Session>>>({});
  const [needsLogin, setNeedsLogin] = useState(false);
  const [authError, setAuthError] = useState('');
  const [dirtyModes, setDirtyModes] = useState<Record<TrainingMode, boolean>>(EMPTY_DIRTY_MODES);

  const hasUnsavedWork = Object.values(dirtyModes).some(Boolean);

  useEffect(() => {
    void (async () => {
      try {
        const status = await api.getAuthStatus();
        setNeedsLogin(!status.authenticated);
        setAuthError('');
      } catch (error) {
        setAuthError(error instanceof Error ? error.message : 'Could not reach the local server.');
      }
    })();
  }, []);

  useEffect(() => {
    const handleUnauthorized = () => {
      setNeedsLogin(true);
      setAuthError('');
    };
    window.addEventListener(UNAUTHORIZED_EVENT, handleUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, handleUnauthorized);
  }, []);

  useEffect(() => {
    if (!hasUnsavedWork) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [hasUnsavedWork]);

  const handleSessionComplete = (session: Session) => {
    setLastSessions(prev => ({ ...prev, [session.mode]: session }));
    setCompletedSession(session);
  };

  const handleRestart = (mode: TrainingMode) => {
    setCompletedSession(null);
    setActiveMode(mode);
  };

  const setModeDirty = (mode: TrainingMode, dirty: boolean) => {
    setDirtyModes(prev => (prev[mode] === dirty ? prev : { ...prev, [mode]: dirty }));
  };

  const selectTab = (tab: ActiveTab) => {
    setActiveTab(tab);
    if (tab === 'HISTORY' || tab === 'PROGRESS') {
      setActiveMode(null);
    } else if (tab === 'LIVE_COACH') {
      setActiveMode('LIVE_COACH');
    } else if (tab === 'CONVERSATION') {
      setActiveMode('CONVERSATION');
    } else if (tab === 'INTERVIEW') {
      setActiveMode('INTERVIEW');
    }
  };

  const lock = async () => {
    if (hasUnsavedWork && !window.confirm('You have an in-progress session. Locking now will leave this page and may lose unsaved work. Continue?')) {
      return;
    }
    try {
      await api.logout();
    } finally {
      setNeedsLogin(true);
      setAuthError('');
    }
  };

  if (authError) {
    return (
      <div className="min-h-screen flex items-center justify-center p-6 bg-[var(--color-canvas)]">
        <div className="empty-state max-w-md">
          <div className="flex items-center justify-center gap-2 text-red-700 mb-2">
            <AlertCircle className="w-5 h-5" />
            <p className="text-sm font-bold">Server not available</p>
          </div>
          <p className="text-sm text-[var(--color-muted)]">{authError}</p>
          <p className="text-sm text-[var(--color-muted)] mt-3">
            Start the app with <code>npm run dev:all</code> and keep the local API running.
          </p>
        </div>
      </div>
    );
  }

  if (needsLogin) {
    return (
      <PasscodeGate
        onUnlock={async (passcode) => {
          await api.login(passcode);
          setNeedsLogin(false);
          setAuthError('');
        }}
      />
    );
  }

  return (
    <div className="min-h-screen bg-[var(--color-canvas)]">
      <Navbar
        activeTab={activeTab}
        setActiveTab={selectTab}
        onLock={() => void lock()}
      />

      <main className="max-w-[76rem] mx-auto px-4 sm:px-6 py-6 sm:py-8">
        <div className="animate-fade-in">
          {completedSession ? (
            <SessionComplete
              session={completedSession}
              onRetry={() => handleRestart(completedSession.mode)}
              onDone={() => {
                setCompletedSession(null);
                setActiveMode(null);
                setActiveTab('HISTORY');
              }}
            />
          ) : (
            <>
              <div style={{ display: activeTab === 'HISTORY' ? 'block' : 'none' }}>
                <SessionHistory
                  onPractice={(mode) => {
                    setCompletedSession(null);
                    selectTab(mode);
                  }}
                />
              </div>
              <div style={{ display: activeTab === 'PROGRESS' ? 'block' : 'none' }}>
                <ProgressDashboard />
              </div>
              <div style={{ display: activeTab === 'HISTORY' || activeTab === 'PROGRESS' ? 'none' : 'block' }}>
                <ModesHub
                  onSessionComplete={handleSessionComplete}
                  activeMode={activeMode}
                  activeTab={activeTab}
                  onClearActiveMode={() => {
                    setActiveMode(null);
                    setActiveTab('LIVE_COACH');
                  }}
                  previousAttemptSession={activeMode ? (lastSessions[activeMode] ?? null) : null}
                  onDirtyChange={setModeDirty}
                />
              </div>
            </>
          )}
        </div>
      </main>

      <footer className="max-w-[76rem] mx-auto px-4 sm:px-6 pb-8">
        <p className="text-[11px] text-center text-[var(--color-muted)]">
          Voice sessions are evaluated by your configured AI provider. Camera and microphone are requested only when a live session starts.
        </p>
      </footer>
    </div>
  );
};

export default App;
