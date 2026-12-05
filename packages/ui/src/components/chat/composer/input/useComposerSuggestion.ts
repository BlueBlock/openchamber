import type { useComposerAutocompleteState } from './useComposerAutocompleteState';
import type { useComposerControls } from './useComposerControls';
import type { useComposerDictation } from './useComposerDictation';
import type { useComposerDraftText } from './useComposerDraftText';
import type { useComposerEditorState } from './useComposerEditorState';
import type { useComposerMobileShell } from './useComposerMobileShell';
import type { useComposerPreferences } from './useComposerPreferences';
import type { useComposerQueueState } from './useComposerQueueState';
import type { useComposerSendAvailability } from './useComposerSendAvailability';
import type { useComposerSessionScope } from './useComposerSessionScope';
import React from 'react';
import { dismissSessionSuggestion, useSessionAssistSuggestion } from '@/hooks/useSessionAssist';
import { useSessionAssistOutcomeSync } from '@/hooks/useSessionAssistOutcomeSync';
import { sessionAssistOutcomeTracker, type SuggestionOutcomeTracker } from '@/lib/sessionAssistOutcome';
import { useComposerTextValue } from '../../composer/state/composerText';

type Dependencies = {
    sessionScope: Pick<ReturnType<typeof useComposerSessionScope>, 'currentSessionId' | 'currentSessionDirectoryForSync' | 'currentDirectory' | 'newSessionDraftOpen' | 'isBtwActive' | 'isBtwPanelVisible' | 'inputMode' | 'hasPendingForm' | 'hasPendingPermission'>;
    sendAvailability: Pick<ReturnType<typeof useComposerSendAvailability>, 'hasContent'>;
    queueState: Pick<ReturnType<typeof useComposerQueueState>, 'queuedMessages'>;
    autocompleteState: Pick<ReturnType<typeof useComposerAutocompleteState>, 'openAutocomplete'>;
    controls: Pick<ReturnType<typeof useComposerControls>, 'desktopDictating'>;
    dictation: Pick<ReturnType<typeof useComposerDictation>, 'recordingActive'>;
    preferences: Pick<ReturnType<typeof useComposerPreferences>, 'isMobile'>;
    mobileShell: Pick<ReturnType<typeof useComposerMobileShell>, 'mobileComposerExpanded' | 'mobileShell'>;
    editorState: Pick<ReturnType<typeof useComposerEditorState>, 'composerRef'>;
    draftText: Pick<ReturnType<typeof useComposerDraftText>, 'setMessage' | 'composerText'>;
    outcomeTracker?: SuggestionOutcomeTracker;
};

export function useComposerSuggestion({
    sessionScope, sendAvailability, queueState, autocompleteState, controls, dictation,
    preferences, mobileShell: mobile, editorState, draftText, outcomeTracker = sessionAssistOutcomeTracker,
}: Dependencies) {
    const {
        currentSessionId, currentSessionDirectoryForSync, currentDirectory, newSessionDraftOpen,
        isBtwActive, isBtwPanelVisible, inputMode, hasPendingForm, hasPendingPermission,
    } = sessionScope;
    const { hasContent } = sendAvailability;
    const { queuedMessages } = queueState;
    const { openAutocomplete } = autocompleteState;
    const { desktopDictating } = controls;
    const { recordingActive } = dictation;
    const { isMobile } = preferences;
    const { mobileComposerExpanded, mobileShell } = mobile;
    const { composerRef } = editorState;
    const { setMessage, composerText } = draftText;

    const suggestionDirectory = currentSessionDirectoryForSync ?? currentDirectory ?? undefined;
    const hasRawText = useComposerTextValue(composerText, (text) => text.length > 0);

    const { suggestion, forMessageID } = useSessionAssistSuggestion(
        currentSessionId ?? '',
        suggestionDirectory,
    );

    const [dismissedKey, setDismissedKey] = React.useState<string | null>(null);
    const currentKey = currentSessionId && forMessageID ? `${currentSessionId}:${forMessageID}` : null;

    const eligible = Boolean(suggestion)
        && !hasRawText
        && !hasContent
        && !newSessionDraftOpen
        && !isBtwActive
        && !isBtwPanelVisible
        && inputMode === 'normal'
        && queuedMessages.length === 0
        && !hasPendingForm
        && !hasPendingPermission
        && !desktopDictating
        && !recordingActive
        && openAutocomplete === null;

    const activeSuggestion = eligible && dismissedKey !== currentKey ? suggestion : null;
    const inlineSuggestion = !isMobile ? activeSuggestion : null;

    useSessionAssistOutcomeSync(outcomeTracker, currentSessionId, forMessageID, activeSuggestion);

    const applyAssistSuggestion = React.useCallback((text: string) => {
        if (currentSessionId && forMessageID) {
            outcomeTracker.markAcceptedInDraft(currentSessionId, forMessageID, text);
        }
        if (composerRef.current && (!isMobile || mobileComposerExpanded)) {
            const current = composerRef.current.getValue();
            composerRef.current.replaceRange(0, current.length, text, text.length, text.length);
            composerRef.current.focus();
            return;
        }
        setMessage(text);
        if (isMobile && !mobileComposerExpanded) {
            mobileShell.expand();
            composerRef.current?.setSelection(text.length, text.length);
        }
    }, [composerRef, currentSessionId, forMessageID, isMobile, mobileComposerExpanded, mobileShell, outcomeTracker, setMessage]);

    const dismissAssistSuggestion = React.useCallback(() => {
        if (!currentSessionId || !currentKey) return;
        if (forMessageID && suggestion) {
            outcomeTracker.markDismissed(currentSessionId, forMessageID, suggestion);
        }
        setDismissedKey(currentKey);
        void dismissSessionSuggestion(currentSessionId, suggestionDirectory).catch((error) => {
            console.warn('Failed to dismiss suggestion:', error);
        });
    }, [currentKey, currentSessionId, forMessageID, outcomeTracker, suggestion, suggestionDirectory]);

    return {
        activeSuggestion,
        inlineSuggestion,
        applyAssistSuggestion,
        dismissAssistSuggestion,
    };
}
