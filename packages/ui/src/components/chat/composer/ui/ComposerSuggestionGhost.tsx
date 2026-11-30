import React from 'react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/lib/i18n';
import { formatShortcutForDisplay } from '@/lib/shortcuts';

interface ComposerSuggestionGhostProps {
    suggestion: string;
    onApply: (text: string) => void;
}

export const ComposerSuggestionGhost: React.FC<ComposerSuggestionGhostProps> = React.memo(({ suggestion, onApply }) => {
    const { t } = useI18n();

    return (
        <div
            dir="ltr"
            data-composer-suggestion-ghost="true"
            className="pointer-events-none absolute inset-x-0 top-0 z-20 flex items-center gap-2 ps-3 pe-3 pt-4 typography-markdown md:typography-ui-label"
        >
            <span dir="auto" className="min-w-0 truncate text-muted-foreground">
                {suggestion}
            </span>
            <Tooltip>
                <TooltipTrigger asChild>
                    <button
                        type="button"
                        tabIndex={-1}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => onApply(suggestion)}
                        aria-label={t('chat.suggestion.applyAria')}
                        className="pointer-events-auto inline-flex shrink-0 cursor-pointer items-center rounded px-1.5 py-0.5 oc-tile-inset typography-micro text-muted-foreground transition-colors hover:text-foreground"
                    >
                        <kbd className="font-sans">{formatShortcutForDisplay('tab')}</kbd>
                    </button>
                </TooltipTrigger>
                <TooltipContent side="top" sideOffset={6} className="max-w-sm whitespace-pre-wrap">
                    {suggestion}
                </TooltipContent>
            </Tooltip>
        </div>
    );
});

ComposerSuggestionGhost.displayName = 'ComposerSuggestionGhost';
