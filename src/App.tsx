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

export const App: React.FC = () => {
  const [activeTab, setActiveTab] = useState<ActiveTab>('LIVE_COACH');
  const [completedSession, setCompletedSession] = useState<Session | null>(null);
  const [activeMode, setActiveMode] = useState<TrainingMode | null>('LIVE_COACH');
  const [lastSessions, setLastSessions] = useState<Partial<Record<TrainingMode, Session>>>({});
  const [needsLogin, setNeedsLogin] = useState(false);
  const [authEpoch, setAuthEpoch] = useState(0);
  const [saveError, setSaveError] = useState('');

  useEffect(() => {
    void api.getAuthStatus()
      .then((status) => {
        if (status.enabled && !status.authenticated) setNeedsLogin(true);
      })
      .catch((error) => {
        if ((error as Error)?.name !== 'AbortError') {
          console.warn('Could not check auth status:', error);
        }
      });
    const onUnauthorized = () => setNeedsLogin(true);
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, []);

  useEffect(() => {
    void api.getLatestSessions()
      .then((items) => {
        setLastSessions(items as Partial<Record<TrainingMode, Session>>);
      })
      .catch((error) => {
        if ((error as Error)?.name !== 'AbortError') {
          console.warn('Could not load latest sessions:', error);
        }
      });
  }, [authEpoch]);

  const selectTab = (tab: ActiveTab) => {
    setCompletedSession(null);
    setSaveError('');
    setActiveTab(tab);
    setActiveMode(tab === 'HISTORY' || tab === 'PROGRESS' ? null : tab);
  };

  const persistSession = async (session: Session) => {
    try {
      await api.saveSession(session);
      setSaveError('');
    } catch (error) {
      setSaveError(`Session completed but could not be saved: ${(error as Error).message}`);
    }
  };

  const handleSessionComplete = async (session: Session) => {
    await persistSession(session);
    setLastSessions((current) => ({ ...current, [session.mode]: session }));
    setCompletedSession(session);
  };

  const handleUnlock = async (passcode: string) => {
    await api.login(passcode);
    setNeedsLogin(false);
    setSaveError('');
    setAuthEpoch((value) => value + 1);
  };

  const handleLock = () => {
    void api.logout();
    setNeedsLogin(true);
  };

  if (needsLogin) return <PasscodeGate onUnlock={handleUnlock} />;

  return (
    <div className="app-shell">
      <Navbar
        activeTab={activeTab}
        setActiveTab={selectTab}
        onLock={handleLock}
      />

      <main className="flex-1 w-full max-w-6xl mx-auto px-4 lg:px-8 py-6">
        {saveError && completedSession && (
          <div className="interview-error save-error" role="alert">
            <AlertCircle className="w-4 h-4" />
            <span>{saveError}</span>
            <button onClick={() => void persistSession(completedSession)} className="link-button">
              Retry save
            </button>
          </div>
        )}

        {activeTab === 'HISTORY' ? (
          <SessionHistory onPractice={(mode) => selectTab(mode)} />
        ) : activeTab === 'PROGRESS' ? (
          <ProgressDashboard />
        ) : completedSession ? (
          <SessionComplete
            session={completedSession}
            onRetry={() => setCompletedSession(null)}
            onDone={() => setCompletedSession(null)}
          />
        ) : (
          <ModesHub
            activeMode={activeMode}
            onClearActiveMode={() => setActiveMode(null)}
            onSessionComplete={handleSessionComplete}
            previousAttemptSession={activeMode ? lastSessions[activeMode] ?? null : null}
          />
        )}
      </main>
    </div>
  );
};

export default App;
