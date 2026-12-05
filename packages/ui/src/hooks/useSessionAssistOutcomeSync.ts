import React from 'react';
import type { SuggestionOutcomeTracker } from '@/lib/sessionAssistOutcome';

export function useSessionAssistOutcomeSync(
  outcomeTracker: SuggestionOutcomeTracker,
  sessionId: string | null | undefined,
  forMessageID: string | null,
  activeSuggestion: string | null,
): void {
  React.useEffect(() => {
    if (!sessionId) return;
    outcomeTracker.syncForMessageID(sessionId, forMessageID);
  }, [forMessageID, outcomeTracker, sessionId]);

  React.useEffect(() => {
    if (!sessionId || !forMessageID || !activeSuggestion) return;
    outcomeTracker.markShown(sessionId, forMessageID, activeSuggestion);
  }, [activeSuggestion, forMessageID, outcomeTracker, sessionId]);
}
