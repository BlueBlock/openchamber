import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { installHookTestDom } from '@/components/session/sidebar/test-utils/testDom';
import { createSuggestionOutcomeTracker, type SessionAssistOutcomePayload } from '@/lib/sessionAssistOutcome';
import { createComposerText } from '../state/composerText';

let currentAssistState: { suggestion: string | null; forMessageID: string | null } = {
    suggestion: null,
    forMessageID: null,
};
const dismissedCalls: Array<{ sessionId: string; directory?: string | null }> = [];

mock.module('@/hooks/useSessionAssist', () => ({
    useSessionAssistSuggestion: () => currentAssistState,
    dismissSessionSuggestion: async (sessionId: string, directory?: string | null) => {
        dismissedCalls.push({ sessionId, directory });
    },
}));

const { useComposerSuggestion } = await import('./useComposerSuggestion');

const flushMicrotasks = async () => {
    await Promise.resolve();
    await Promise.resolve();
};

let dom: ReturnType<typeof installHookTestDom>;
let root: Root;
let latestHook: ReturnType<typeof useComposerSuggestion>;

function Probe({
    sessionId,
    composerText,
    outcomeTracker,
    onSetMessage,
}: {
    sessionId: string;
    composerText: ReturnType<typeof createComposerText>;
    outcomeTracker: ReturnType<typeof createSuggestionOutcomeTracker>;
    onSetMessage: (next: string) => void;
}) {
    latestHook = useComposerSuggestion({
        sessionScope: {
            currentSessionId: sessionId,
            currentSessionDirectoryForSync: '/repo',
            currentDirectory: '/repo',
            newSessionDraftOpen: false,
            isBtwActive: false,
            isBtwPanelVisible: false,
            inputMode: 'normal',
            hasPendingForm: false,
            hasPendingPermission: false,
        },
        sendAvailability: { hasContent: false },
        queueState: { queuedMessages: [] },
        autocompleteState: { openAutocomplete: null },
        controls: { desktopDictating: false },
        dictation: { recordingActive: false },
        preferences: { isMobile: false },
        mobileShell: {
            mobileComposerExpanded: false,
            mobileShell: { expand: () => {} } as never,
        },
        editorState: { composerRef: { current: null } },
        draftText: { setMessage: onSetMessage, composerText },
        outcomeTracker,
    });
    return null;
}

beforeEach(() => {
    dom = installHookTestDom();
    root = createRoot(dom.container);
    currentAssistState = { suggestion: null, forMessageID: null };
    dismissedCalls.length = 0;
});

afterEach(() => {
    act(() => { root.unmount(); });
    dom.restore();
});

describe('useComposerSuggestion implicit outcome tracking', () => {
    test('records accepted and accepted_edited when applied via hook before user send', async () => {
        const reported: SessionAssistOutcomePayload[] = [];
        const tracker = createSuggestionOutcomeTracker((payload) => { reported.push(payload); });
        const composerText = createComposerText('');
        let draft = '';
        const setMessage = (next: string) => {
            draft = next;
            composerText.set(next);
        };

        currentAssistState = { suggestion: 'Run the test suite.', forMessageID: 'msg_1' };
        act(() => {
            root.render(<Probe sessionId="ses_1" composerText={composerText} outcomeTracker={tracker} onSetMessage={setMessage} />);
        });
        expect(latestHook.activeSuggestion).toBe('Run the test suite.');

        act(() => { latestHook.applyAssistSuggestion('Run the test suite.'); });
        expect(draft).toBe('Run the test suite.');

        tracker.recordUserSend('ses_1', draft);
        await flushMicrotasks();

        expect(reported).toEqual([
            {
                sessionId: 'ses_1',
                forMessageID: 'msg_1',
                suggestion: 'Run the test suite.',
                outcome: 'accepted',
            },
        ]);

        act(() => {
            setMessage('');
            currentAssistState = { suggestion: 'Inspect the diff.', forMessageID: 'msg_2' };
            root.render(<Probe sessionId="ses_1" composerText={composerText} outcomeTracker={tracker} onSetMessage={setMessage} />);
        });
        act(() => { latestHook.applyAssistSuggestion('Inspect the diff.'); });
        tracker.recordUserSend('ses_1', 'Inspect the diff in packages/web');
        await flushMicrotasks();

        expect(reported[1]).toEqual({
            sessionId: 'ses_1',
            forMessageID: 'msg_2',
            suggestion: 'Inspect the diff.',
            outcome: 'accepted_edited',
            sentText: 'Inspect the diff in packages/web',
        });
    });

    test('records dismissed once and ignores subsequent sends for the same message', async () => {
        const reported: SessionAssistOutcomePayload[] = [];
        const tracker = createSuggestionOutcomeTracker((payload) => { reported.push(payload); });
        const composerText = createComposerText('');

        currentAssistState = { suggestion: 'Commit changes.', forMessageID: 'msg_3' };
        act(() => {
            root.render(<Probe sessionId="ses_1" composerText={composerText} outcomeTracker={tracker} onSetMessage={() => {}} />);
        });

        act(() => { latestHook.dismissAssistSuggestion(); });
        tracker.recordUserSend('ses_1', 'Do something else');
        await flushMicrotasks();

        expect(dismissedCalls).toEqual([{ sessionId: 'ses_1', directory: '/repo' }]);
        expect(reported).toEqual([
            {
                sessionId: 'ses_1',
                forMessageID: 'msg_3',
                suggestion: 'Commit changes.',
                outcome: 'dismissed',
            },
        ]);
    });

    test('records overridden when user types their own message instead of accepting', async () => {
        const reported: SessionAssistOutcomePayload[] = [];
        const tracker = createSuggestionOutcomeTracker((payload) => { reported.push(payload); });
        const composerText = createComposerText('');

        currentAssistState = { suggestion: 'Open a PR.', forMessageID: 'msg_4' };
        act(() => {
            root.render(<Probe sessionId="ses_1" composerText={composerText} outcomeTracker={tracker} onSetMessage={() => {}} />);
        });

        act(() => { composerText.set('Check lint first'); });
        expect(latestHook.activeSuggestion).toBeNull();

        tracker.recordUserSend('ses_1', 'Check lint first');
        await flushMicrotasks();

        expect(reported).toEqual([
            {
                sessionId: 'ses_1',
                forMessageID: 'msg_4',
                suggestion: 'Open a PR.',
                outcome: 'overridden',
                sentText: 'Check lint first',
            },
        ]);
    });
});
