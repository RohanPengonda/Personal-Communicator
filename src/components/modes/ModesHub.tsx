import React from 'react';
import type { ActiveTab } from '../layout/Navbar';
import type { Session, TrainingMode } from '../../types';
import { LiveCoachMode } from './LiveCoachMode';
import { ConversationMode } from './ConversationMode';
import { InterviewMode } from './InterviewMode';

interface ModesHubProps {
  onSessionComplete: (session: Session) => void;
  activeMode: TrainingMode | null;
  activeTab: ActiveTab;
  onClearActiveMode: () => void;
  previousAttemptSession?: Session | null;
  onDirtyChange: (mode: TrainingMode, dirty: boolean) => void;
}

export const ModesHub: React.FC<ModesHubProps> = ({
  activeMode,
  activeTab,
  onSessionComplete,
  previousAttemptSession,
  onDirtyChange
}) => {
  // Keep mode components mounted so in-progress answers/recordings survive tab switches.
  return (
    <>
      <div style={{ display: activeTab === 'LIVE_COACH' ? 'block' : 'none' }}>
        <LiveCoachMode
          onSessionComplete={onSessionComplete}
          previousAttemptSession={activeMode === 'LIVE_COACH' ? previousAttemptSession : null}
          onDirtyChange={(dirty) => onDirtyChange('LIVE_COACH', dirty)}
        />
      </div>
      <div style={{ display: activeTab === 'CONVERSATION' ? 'block' : 'none' }}>
        <ConversationMode
          onSessionComplete={onSessionComplete}
          previousAttemptSession={activeMode === 'CONVERSATION' ? previousAttemptSession : null}
          onDirtyChange={(dirty) => onDirtyChange('CONVERSATION', dirty)}
        />
      </div>
      <div style={{ display: activeTab === 'INTERVIEW' ? 'block' : 'none' }}>
        <InterviewMode
          onSessionComplete={onSessionComplete}
          previousAttemptSession={activeMode === 'INTERVIEW' ? previousAttemptSession : null}
          onDirtyChange={(dirty) => onDirtyChange('INTERVIEW', dirty)}
        />
      </div>
    </>
  );
};
