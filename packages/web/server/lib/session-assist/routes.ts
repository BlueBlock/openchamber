import { z } from 'zod';
import type { Response } from '../shared/http-contracts.js';
import type { SuggestionOutcomeRecordInput } from './suggestion-log.js';

const suggestionOutcomeBodySchema = z.object({
  sessionId: z.string().trim().min(1).max(128),
  forMessageID: z.string().trim().min(1).max(128),
  suggestion: z.string().trim().min(1).max(1000),
  outcome: z.enum(['accepted', 'accepted_edited', 'dismissed', 'overridden']),
  sentText: z.string().max(4000).optional(),
});

type OutcomeRouteResponse = Response<{ ok: true } | { error: string }>;

interface SessionAssistRouteApp {
  post: (path: string, handler: (
    req: { body?: unknown },
    res: OutcomeRouteResponse,
  ) => Promise<OutcomeRouteResponse>) => void;
}

export interface SessionAssistRouteOptions {
  recordOutcome: (input: SuggestionOutcomeRecordInput) => Promise<void> | void;
}

export const registerSessionAssistRoutes = (
  app: SessionAssistRouteApp,
  { recordOutcome }: SessionAssistRouteOptions,
) => {
  app.post('/api/session-assist/outcome', async (req, res) => {
    const parsed = suggestionOutcomeBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'invalid session assist outcome payload' });
    }
    try {
      await recordOutcome(parsed.data);
    } catch {
      return res.json({ ok: true });
    }
    return res.json({ ok: true });
  });
};
