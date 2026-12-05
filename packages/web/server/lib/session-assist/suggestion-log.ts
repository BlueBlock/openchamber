import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { isRecord } from '../shared/guards.js';

export const DEFAULT_SUGGESTION_LOG_FILENAME = 'session-assist-suggestions.jsonl';
export const DEFAULT_SUGGESTION_LOG_MAX_ENTRIES = 500;
export const DEFAULT_SUGGESTION_LOG_MAX_BYTES = 256 * 1024;
export const ASSISTANT_TAIL_MAX_CHARS = 240;
export const SUGGESTION_LOG_TEXT_MAX_CHARS = 500;
export const SENT_TEXT_MAX_CHARS = 240;

export type SuggestionLogOutcome =
  | 'persisted'
  | 'empty'
  | 'sanitized_out'
  | 'script_mismatch'
  | 'stale_discarded'
  | 'disabled';

export type SuggestionUserOutcome =
  | 'accepted'
  | 'accepted_edited'
  | 'dismissed'
  | 'overridden';

export interface SuggestionLogEntry {
  kind?: 'generation';
  ts: string;
  sessionId: string;
  forMessageID: string;
  model: string | null;
  assistantTail: string;
  rawSuggestion: string;
  finalSuggestion: string;
  outcome: SuggestionLogOutcome;
}

export interface SuggestionOutcomeLogEntry {
  kind: 'outcome';
  ts: string;
  sessionId: string;
  forMessageID: string;
  suggestion: string;
  outcome: SuggestionUserOutcome;
  sentText?: string;
}

export type SuggestionLogRecordInput = Omit<SuggestionLogEntry, 'kind' | 'ts'> & { ts?: string | undefined };
export type SuggestionOutcomeRecordInput = Omit<SuggestionOutcomeLogEntry, 'kind' | 'ts' | 'sentText'> & {
  ts?: string | undefined;
  sentText?: string | undefined;
};

export interface SuggestionLogFs {
  mkdir: (dirPath: string, options: { recursive: boolean }) => Promise<string | undefined | void>;
  readFile: (filePath: string, encoding: BufferEncoding) => Promise<string>;
  rename: (oldPath: string, newPath: string) => Promise<void>;
  writeFile: (filePath: string, data: string, encoding: BufferEncoding) => Promise<void>;
}

export interface SuggestionLogOptions {
  filePath: string;
  maxEntries?: number;
  maxBytes?: number;
  fs?: SuggestionLogFs;
  now?: () => Date;
}

export function formatAssistantTail(text: string, maxChars = ASSISTANT_TAIL_MAX_CHARS): string {
  const trimmed = text.trim();
  if (!trimmed || maxChars <= 0) return '';
  if (trimmed.length <= maxChars) return trimmed;
  return trimmed.slice(-maxChars);
}

export function formatSentText(text: string, maxChars = SENT_TEXT_MAX_CHARS): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized || maxChars <= 0) return '';
  if (normalized.length <= maxChars) return normalized;
  return normalized.slice(0, maxChars);
}

const trimLinesToBounds = (lines: string[], maxEntries: number, maxBytes: number): string[] => {
  const bounded = lines.slice(-Math.max(1, maxEntries));
  while (bounded.length > 1) {
    const serialized = `${bounded.join('\n')}\n`;
    if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) {
      break;
    }
    bounded.shift();
  }
  return bounded;
};

export function createSuggestionLog({
  filePath,
  maxEntries = DEFAULT_SUGGESTION_LOG_MAX_ENTRIES,
  maxBytes = DEFAULT_SUGGESTION_LOG_MAX_BYTES,
  fs = fsPromises,
  now = () => new Date(),
}: SuggestionLogOptions) {
  let queue: Promise<void> = Promise.resolve();
  let tempCounter = 0;

  const appendLine = async (nextLine: string): Promise<void> => {
    let existingLines: string[] = [];
    try {
      const existing = await fs.readFile(filePath, 'utf8');
      existingLines = existing.split('\n').filter((line) => line.length > 0);
    } catch (error) {
      if (!isRecord(error) || error.code !== 'ENOENT') {
        throw error;
      }
    }
    const nextLines = trimLinesToBounds([...existingLines, nextLine], maxEntries, maxBytes);
    const payload = `${nextLines.join('\n')}\n`;
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const tempPath = `${filePath}.tmp-${process.pid}-${tempCounter++}`;
    await fs.writeFile(tempPath, payload, 'utf8');
    await fs.rename(tempPath, filePath);
  };

  const enqueue = (buildLine: () => string): Promise<void> => {
    const task = queue.then(() => appendLine(buildLine())).catch(() => {});
    queue = task;
    return task;
  };

  const record = (input: SuggestionLogRecordInput): Promise<void> => enqueue(() => {
    const entry: SuggestionLogEntry = {
      kind: 'generation',
      ts: input.ts ?? now().toISOString(),
      sessionId: input.sessionId,
      forMessageID: input.forMessageID,
      model: input.model,
      assistantTail: input.assistantTail,
      rawSuggestion: input.rawSuggestion,
      finalSuggestion: input.finalSuggestion,
      outcome: input.outcome,
    };
    return JSON.stringify(entry);
  });

  const recordOutcome = (input: SuggestionOutcomeRecordInput): Promise<void> => enqueue(() => {
    const includeSentText = input.outcome === 'accepted_edited' || input.outcome === 'overridden';
    const entry: SuggestionOutcomeLogEntry = {
      kind: 'outcome',
      ts: input.ts ?? now().toISOString(),
      sessionId: input.sessionId,
      forMessageID: input.forMessageID,
      suggestion: input.suggestion.replace(/\s+/g, ' ').trim().slice(0, SUGGESTION_LOG_TEXT_MAX_CHARS),
      outcome: input.outcome,
    };
    if (includeSentText) {
      entry.sentText = formatSentText(input.sentText ?? '');
    }
    return JSON.stringify(entry);
  });

  return {
    filePath,
    record,
    recordOutcome,
  };
}
