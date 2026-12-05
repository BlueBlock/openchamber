import { describe, expect, test } from 'bun:test';
import {
  createSuggestionOutcomeTracker,
  SUGGESTION_OUTCOME_SENT_TEXT_MAX_CHARS,
  type SessionAssistOutcomePayload,
} from './sessionAssistOutcome';

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

describe('createSuggestionOutcomeTracker', () => {
  test('emits accepted when an accepted-in-draft suggestion is sent verbatim', async () => {
    const reported: SessionAssistOutcomePayload[] = [];
    const tracker = createSuggestionOutcomeTracker((payload) => { reported.push(payload); });

    tracker.markShown('ses_1', 'msg_1', 'Run the test suite.');
    tracker.markAcceptedInDraft('ses_1', 'msg_1', 'Run the test suite.');
    tracker.recordUserSend('ses_1', '  Run the test suite.  ');
    await flushMicrotasks();

    expect(reported).toEqual([
      {
        sessionId: 'ses_1',
        forMessageID: 'msg_1',
        suggestion: 'Run the test suite.',
        outcome: 'accepted',
      },
    ]);
    expect('sentText' in reported[0]).toBe(false);
  });

  test('emits accepted_edited with bounded sentText when accepted draft is modified before send', async () => {
    const reported: SessionAssistOutcomePayload[] = [];
    const tracker = createSuggestionOutcomeTracker((payload) => { reported.push(payload); });
    const longEdit = `Run the test suite for ${'x'.repeat(300)}`;

    tracker.markShown('ses_1', 'msg_2', 'Run the test suite.');
    tracker.markAcceptedInDraft('ses_1', 'msg_2', 'Run the test suite.');
    tracker.recordUserSend('ses_1', longEdit);
    await flushMicrotasks();

    expect(reported).toHaveLength(1);
    expect(reported[0]).toMatchObject({
      sessionId: 'ses_1',
      forMessageID: 'msg_2',
      suggestion: 'Run the test suite.',
      outcome: 'accepted_edited',
    });
    expect(reported[0].sentText?.length).toBe(SUGGESTION_OUTCOME_SENT_TEXT_MAX_CHARS);
  });

  test('emits overridden when a shown suggestion is ignored and the user sends another prompt', async () => {
    const reported: SessionAssistOutcomePayload[] = [];
    const tracker = createSuggestionOutcomeTracker((payload) => { reported.push(payload); });

    tracker.markShown('ses_1', 'msg_3', 'Open a PR.');
    tracker.recordUserSend('ses_1', 'Check git status first');
    await flushMicrotasks();

    expect(reported).toEqual([
      {
        sessionId: 'ses_1',
        forMessageID: 'msg_3',
        suggestion: 'Open a PR.',
        outcome: 'overridden',
        sentText: 'Check git status first',
      },
    ]);
  });

  test('emits dismissed once per (sessionId, forMessageID) and ignores later sends for that message', async () => {
    const reported: SessionAssistOutcomePayload[] = [];
    const tracker = createSuggestionOutcomeTracker((payload) => { reported.push(payload); });

    tracker.markShown('ses_1', 'msg_4', 'Commit changes.');
    tracker.markDismissed('ses_1', 'msg_4', 'Commit changes.');
    tracker.markDismissed('ses_1', 'msg_4', 'Commit changes.');
    tracker.markShown('ses_1', 'msg_4', 'Commit changes.');
    tracker.recordUserSend('ses_1', 'Something unrelated');
    await flushMicrotasks();

    expect(reported).toEqual([
      {
        sessionId: 'ses_1',
        forMessageID: 'msg_4',
        suggestion: 'Commit changes.',
        outcome: 'dismissed',
      },
    ]);
  });

  test('clears stale tracked suggestion when forMessageID changes or becomes null', async () => {
    const reported: SessionAssistOutcomePayload[] = [];
    const tracker = createSuggestionOutcomeTracker((payload) => { reported.push(payload); });

    tracker.markShown('ses_1', 'msg_old', 'Run tests');
    tracker.syncForMessageID('ses_1', null);
    tracker.recordUserSend('ses_1', 'Unrelated prompt on a newer turn');
    await flushMicrotasks();

    expect(reported).toEqual([]);
  });

  test('swallows synchronous throws and async rejections from the reporter', async () => {
    const syncThrowing = createSuggestionOutcomeTracker(() => {
      throw new Error('sync failure');
    });
    expect(() => {
      syncThrowing.markShown('ses_1', 'msg_5', 'Run tests');
      syncThrowing.markDismissed('ses_1', 'msg_5', 'Run tests');
    }).not.toThrow();

    const asyncRejecting = createSuggestionOutcomeTracker(async () => {
      throw new Error('network down');
    });
    asyncRejecting.markShown('ses_1', 'msg_6', 'Run tests');
    asyncRejecting.recordUserSend('ses_1', 'Check logs');
    await flushMicrotasks();
  });
});
