import { describe, expect, it } from 'vitest';
import { formatSuggestionReviewSummary, summarizeSuggestionLog } from './review-summary.js';

describe('session assist review summary', () => {
  it('joins generation and outcome entries, computes counts/rates, and lists recent missed items newest first', () => {
    const lines = [
      JSON.stringify({
        ts: '2026-12-05T10:00:00.000Z',
        sessionId: 'ses_1',
        forMessageID: 'msg_1',
        model: 'openai/gpt-5-mini',
        assistantTail: 'Committed and pushed everything.',
        rawSuggestion: 'Run tests',
        finalSuggestion: 'Run tests',
        outcome: 'persisted',
      }),
      JSON.stringify({
        kind: 'generation',
        ts: '2026-12-05T10:01:00.000Z',
        sessionId: 'ses_1',
        forMessageID: 'msg_2',
        model: 'openai/gpt-5-mini',
        assistantTail: 'Loose threads open if you want later.',
        rawSuggestion: 'Apply wip-place stash',
        finalSuggestion: 'Apply wip-place stash',
        outcome: 'persisted',
      }),
      JSON.stringify({
        kind: 'generation',
        ts: '2026-12-05T10:02:00.000Z',
        sessionId: 'ses_1',
        forMessageID: 'msg_3',
        model: 'openai/gpt-5-mini',
        assistantTail: 'Finished refactor.',
        rawSuggestion: 'Run unit tests',
        finalSuggestion: 'Run unit tests',
        outcome: 'persisted',
      }),
      JSON.stringify({
        kind: 'generation',
        ts: '2026-12-05T10:03:00.000Z',
        sessionId: 'ses_1',
        forMessageID: 'msg_4',
        model: 'openai/gpt-5-mini',
        assistantTail: 'Ready for review.',
        rawSuggestion: 'Open a PR',
        finalSuggestion: 'Open a PR',
        outcome: 'persisted',
      }),
      JSON.stringify({
        kind: 'generation',
        ts: '2026-12-05T10:04:00.000Z',
        sessionId: 'ses_1',
        forMessageID: 'msg_5',
        model: 'openai/gpt-5-mini',
        assistantTail: 'Waiting on next task.',
        rawSuggestion: 'Inspect diff',
        finalSuggestion: 'Inspect diff',
        outcome: 'persisted',
      }),
      JSON.stringify({
        kind: 'generation',
        ts: '2026-12-05T10:05:00.000Z',
        sessionId: 'ses_1',
        forMessageID: 'msg_6',
        model: 'openai/gpt-5-mini',
        assistantTail: 'All done.',
        rawSuggestion: '',
        finalSuggestion: '',
        outcome: 'empty',
      }),
      JSON.stringify({
        kind: 'generation',
        ts: '2026-12-05T10:06:00.000Z',
        sessionId: 'ses_1',
        forMessageID: 'msg_7',
        model: 'openai/gpt-5-mini',
        assistantTail: 'Done.',
        rawSuggestion: 'Yes, I can help!',
        finalSuggestion: '',
        outcome: 'sanitized_out',
      }),
      JSON.stringify({
        kind: 'outcome',
        ts: '2026-12-05T10:00:10.000Z',
        sessionId: 'ses_1',
        forMessageID: 'msg_1',
        suggestion: 'Run tests',
        outcome: 'accepted',
      }),
      JSON.stringify({
        kind: 'outcome',
        ts: '2026-12-05T10:01:10.000Z',
        sessionId: 'ses_1',
        forMessageID: 'msg_2',
        suggestion: 'Apply wip-place stash',
        outcome: 'dismissed',
      }),
      JSON.stringify({
        kind: 'outcome',
        ts: '2026-12-05T10:01:20.000Z',
        sessionId: 'ses_1',
        forMessageID: 'msg_2',
        suggestion: 'Apply wip-place stash',
        outcome: 'overridden',
        sentText: 'duplicate should be ignored',
      }),
      JSON.stringify({
        kind: 'outcome',
        ts: '2026-12-05T10:02:10.000Z',
        sessionId: 'ses_1',
        forMessageID: 'msg_3',
        suggestion: 'Run unit tests',
        outcome: 'accepted_edited',
        sentText: 'Run unit tests for session-assist',
      }),
      JSON.stringify({
        kind: 'outcome',
        ts: '2026-12-05T10:03:10.000Z',
        sessionId: 'ses_1',
        forMessageID: 'msg_4',
        suggestion: 'Open a PR',
        outcome: 'overridden',
        sentText: 'Check the build log first',
      }),
      '{not valid json',
      JSON.stringify({ unexpected: true }),
    ];

    const summary = summarizeSuggestionLog(lines.join('\n'), { recentLimit: 2 });

    expect(summary.counts).toEqual({
      totalGenerations: 7,
      persisted: 5,
      empty: 1,
      sanitized_out: 1,
      script_mismatch: 0,
      stale_discarded: 0,
      disabled: 0,
      accepted: 1,
      accepted_edited: 1,
      dismissed: 1,
      overridden: 1,
      unacted: 1,
      malformedLines: 2,
    });

    expect(summary.rates.persisted).toBeCloseTo(5 / 7);
    expect(summary.rates.empty).toBeCloseTo(1 / 7);
    expect(summary.rates.sanitized_out).toBeCloseTo(1 / 7);
    expect(summary.rates.accepted).toBeCloseTo(1 / 5);
    expect(summary.rates.accepted_edited).toBeCloseTo(1 / 5);
    expect(summary.rates.dismissed).toBeCloseTo(1 / 5);
    expect(summary.rates.overridden).toBeCloseTo(1 / 5);
    expect(summary.rates.unacted).toBeCloseTo(1 / 5);

    expect(summary.recentMissed).toEqual([
      {
        ts: '2026-12-05T10:03:10.000Z',
        sessionId: 'ses_1',
        forMessageID: 'msg_4',
        model: 'openai/gpt-5-mini',
        outcome: 'overridden',
        assistantTail: 'Ready for review.',
        finalSuggestion: 'Open a PR',
        sentText: 'Check the build log first',
      },
      {
        ts: '2026-12-05T10:02:10.000Z',
        sessionId: 'ses_1',
        forMessageID: 'msg_3',
        model: 'openai/gpt-5-mini',
        outcome: 'accepted_edited',
        assistantTail: 'Finished refactor.',
        finalSuggestion: 'Run unit tests',
        sentText: 'Run unit tests for session-assist',
      },
    ]);

    const formatted = formatSuggestionReviewSummary(summary);
    expect(formatted).toContain('Session Assist Review (7 generations)');
    expect(formatted).toContain('accepted=1 (20.0%)');
    expect(formatted).toContain('unacted=1 (20.0%)');
    expect(formatted).toContain('[overridden]');
    expect(formatted).toContain('Check the build log first');
  });

  it('handles empty logs and orphan outcomes whose generation rotated out', () => {
    const empty = summarizeSuggestionLog('');
    expect(empty.counts.totalGenerations).toBe(0);
    expect(empty.rates.persisted).toBe(0);
    expect(empty.rates.accepted).toBe(0);
    expect(formatSuggestionReviewSummary(empty)).toContain('Recent missed suggestions: none');

    const orphan = summarizeSuggestionLog(JSON.stringify({
      kind: 'outcome',
      ts: '2026-12-05T11:00:00.000Z',
      sessionId: 'ses_old',
      forMessageID: 'msg_old',
      suggestion: 'Deploy now',
      outcome: 'overridden',
      sentText: 'Wait for QA',
    }));
    expect(orphan.counts.overridden).toBe(1);
    expect(orphan.counts.unacted).toBe(0);
    expect(orphan.rates.overridden).toBe(1);
    expect(orphan.recentMissed).toEqual([
      {
        ts: '2026-12-05T11:00:00.000Z',
        sessionId: 'ses_old',
        forMessageID: 'msg_old',
        model: null,
        outcome: 'overridden',
        assistantTail: '',
        finalSuggestion: 'Deploy now',
        sentText: 'Wait for QA',
      },
    ]);
  });
});
