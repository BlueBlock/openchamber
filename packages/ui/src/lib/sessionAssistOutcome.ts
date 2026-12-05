import { runtimeFetch } from './runtime-fetch';

export const SUGGESTION_OUTCOME_SENT_TEXT_MAX_CHARS = 240;
const SUGGESTION_OUTCOME_TEXT_MAX_CHARS = 500;
const MAX_EMITTED_KEYS = 200;

export type SessionAssistUserOutcome =
  | 'accepted'
  | 'accepted_edited'
  | 'dismissed'
  | 'overridden';

export interface SessionAssistOutcomePayload {
  sessionId: string;
  forMessageID: string;
  suggestion: string;
  outcome: SessionAssistUserOutcome;
  sentText?: string;
}

interface TrackedSuggestion {
  forMessageID: string;
  suggestion: string;
  acceptedInDraft: boolean;
}

export type SuggestionOutcomeReporter = (payload: SessionAssistOutcomePayload) => void | Promise<void>;

const normalizeText = (value: string, maxChars: number): string => {
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (!normalized || maxChars <= 0) return '';
  if (normalized.length <= maxChars) return normalized;
  return normalized.slice(0, maxChars);
};

export async function postSessionAssistOutcome(payload: SessionAssistOutcomePayload): Promise<void> {
  await runtimeFetch('/api/session-assist/outcome', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(5_000),
  });
}

export function createSuggestionOutcomeTracker(report: SuggestionOutcomeReporter) {
  const activeBySession = new Map<string, TrackedSuggestion>();
  const emittedKeys = new Set<string>();

  const keyOf = (sessionId: string, forMessageID: string) => `${sessionId}:${forMessageID}`;

  const rememberEmitted = (key: string) => {
    emittedKeys.add(key);
    while (emittedKeys.size > MAX_EMITTED_KEYS) {
      const oldest = emittedKeys.values().next();
      if (oldest.done) break;
      emittedKeys.delete(oldest.value);
    }
  };

  const emitOnce = (payload: SessionAssistOutcomePayload) => {
    const key = keyOf(payload.sessionId, payload.forMessageID);
    if (emittedKeys.has(key)) return;
    rememberEmitted(key);
    activeBySession.delete(payload.sessionId);
    void Promise.resolve()
      .then(() => report(payload))
      .catch(() => {});
  };

  const markShown = (sessionId: string, forMessageID: string, suggestion: string) => {
    const cleanSuggestion = normalizeText(suggestion, SUGGESTION_OUTCOME_TEXT_MAX_CHARS);
    if (!sessionId || !forMessageID || !cleanSuggestion) return;
    if (emittedKeys.has(keyOf(sessionId, forMessageID))) return;
    const existing = activeBySession.get(sessionId);
    if (existing && existing.forMessageID === forMessageID && existing.suggestion === cleanSuggestion) return;
    activeBySession.set(sessionId, {
      forMessageID,
      suggestion: cleanSuggestion,
      acceptedInDraft: false,
    });
  };

  const markAcceptedInDraft = (sessionId: string, forMessageID: string, suggestion: string) => {
    const cleanSuggestion = normalizeText(suggestion, SUGGESTION_OUTCOME_TEXT_MAX_CHARS);
    if (!sessionId || !forMessageID || !cleanSuggestion) return;
    if (emittedKeys.has(keyOf(sessionId, forMessageID))) return;
    activeBySession.set(sessionId, {
      forMessageID,
      suggestion: cleanSuggestion,
      acceptedInDraft: true,
    });
  };

  const markDismissed = (sessionId: string, forMessageID: string, suggestion: string) => {
    const cleanSuggestion = normalizeText(suggestion, SUGGESTION_OUTCOME_TEXT_MAX_CHARS);
    if (!sessionId || !forMessageID || !cleanSuggestion) return;
    emitOnce({
      sessionId,
      forMessageID,
      suggestion: cleanSuggestion,
      outcome: 'dismissed',
    });
  };

  const recordUserSend = (sessionId: string, sentText: string) => {
    if (!sessionId) return;
    const active = activeBySession.get(sessionId);
    if (!active) return;
    const trimmedSent = sentText.trim();
    const trimmedSuggestion = active.suggestion.trim();
    if (active.acceptedInDraft) {
      if (trimmedSent === trimmedSuggestion) {
        emitOnce({
          sessionId,
          forMessageID: active.forMessageID,
          suggestion: active.suggestion,
          outcome: 'accepted',
        });
        return;
      }
      emitOnce({
        sessionId,
        forMessageID: active.forMessageID,
        suggestion: active.suggestion,
        outcome: 'accepted_edited',
        sentText: normalizeText(trimmedSent, SUGGESTION_OUTCOME_SENT_TEXT_MAX_CHARS),
      });
      return;
    }
    emitOnce({
      sessionId,
      forMessageID: active.forMessageID,
      suggestion: active.suggestion,
      outcome: 'overridden',
      sentText: normalizeText(trimmedSent, SUGGESTION_OUTCOME_SENT_TEXT_MAX_CHARS),
    });
  };

  const syncForMessageID = (sessionId: string, forMessageID: string | null) => {
    if (!sessionId) return;
    const active = activeBySession.get(sessionId);
    if (!active) return;
    if (active.forMessageID !== forMessageID) {
      activeBySession.delete(sessionId);
    }
  };

  const reset = () => {
    activeBySession.clear();
    emittedKeys.clear();
  };

  return {
    markShown,
    markAcceptedInDraft,
    markDismissed,
    recordUserSend,
    syncForMessageID,
    reset,
  };
}

export type SuggestionOutcomeTracker = ReturnType<typeof createSuggestionOutcomeTracker>;

export const sessionAssistOutcomeTracker = createSuggestionOutcomeTracker(postSessionAssistOutcome);
