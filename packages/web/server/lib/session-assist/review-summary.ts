import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { DEFAULT_SUGGESTION_LOG_FILENAME } from './suggestion-log.js';

const generationLineSchema = z.object({
  kind: z.literal('generation').optional(),
  ts: z.string(),
  sessionId: z.string(),
  forMessageID: z.string(),
  model: z.string().nullable(),
  assistantTail: z.string(),
  rawSuggestion: z.string(),
  finalSuggestion: z.string(),
  outcome: z.enum(['persisted', 'empty', 'sanitized_out', 'script_mismatch', 'stale_discarded', 'disabled']),
});

const outcomeLineSchema = z.object({
  kind: z.literal('outcome'),
  ts: z.string(),
  sessionId: z.string(),
  forMessageID: z.string(),
  suggestion: z.string(),
  outcome: z.enum(['accepted', 'accepted_edited', 'dismissed', 'overridden']),
  sentText: z.string().optional(),
});

type ParsedGeneration = z.infer<typeof generationLineSchema>;
type ParsedOutcome = z.infer<typeof outcomeLineSchema>;

export interface MissedSuggestionSample {
  ts: string;
  sessionId: string;
  forMessageID: string;
  model: string | null;
  outcome: 'dismissed' | 'overridden' | 'accepted_edited';
  assistantTail: string;
  finalSuggestion: string;
  sentText: string;
}

export interface SuggestionReviewCounts {
  totalGenerations: number;
  persisted: number;
  empty: number;
  sanitized_out: number;
  script_mismatch: number;
  stale_discarded: number;
  disabled: number;
  accepted: number;
  accepted_edited: number;
  dismissed: number;
  overridden: number;
  unacted: number;
  malformedLines: number;
}

export interface SuggestionReviewRates {
  persisted: number;
  empty: number;
  sanitized_out: number;
  accepted: number;
  accepted_edited: number;
  dismissed: number;
  overridden: number;
  unacted: number;
}

export interface SuggestionReviewSummary {
  counts: SuggestionReviewCounts;
  rates: SuggestionReviewRates;
  recentMissed: MissedSuggestionSample[];
}

export interface SummarizeSuggestionLogOptions {
  recentLimit?: number;
}

const DEFAULT_RECENT_LIMIT = 20;

const ratio = (numerator: number, denominator: number): number =>
  (denominator > 0 ? numerator / denominator : 0);

const formatPercent = (value: number): string => `${(value * 100).toFixed(1)}%`;

export function summarizeSuggestionLog(
  rawJsonl: string,
  options: SummarizeSuggestionLogOptions = {},
): SuggestionReviewSummary {
  const recentLimit = Math.max(0, Math.floor(options.recentLimit ?? DEFAULT_RECENT_LIMIT));
  const counts: SuggestionReviewCounts = {
    totalGenerations: 0,
    persisted: 0,
    empty: 0,
    sanitized_out: 0,
    script_mismatch: 0,
    stale_discarded: 0,
    disabled: 0,
    accepted: 0,
    accepted_edited: 0,
    dismissed: 0,
    overridden: 0,
    unacted: 0,
    malformedLines: 0,
  };

  const persistedByKey = new Map<string, ParsedGeneration>();
  const outcomesByKey = new Map<string, ParsedOutcome>();
  const outcomeOrder: string[] = [];

  for (const rawLine of rawJsonl.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsedJson;
    try {
      parsedJson = JSON.parse(line);
    } catch {
      counts.malformedLines += 1;
      continue;
    }

    const outcomeParsed = outcomeLineSchema.safeParse(parsedJson);
    if (outcomeParsed.success) {
      const key = `${outcomeParsed.data.sessionId}:${outcomeParsed.data.forMessageID}`;
      if (!outcomesByKey.has(key)) {
        outcomesByKey.set(key, outcomeParsed.data);
        outcomeOrder.push(key);
      }
      continue;
    }

    const generationParsed = generationLineSchema.safeParse(parsedJson);
    if (generationParsed.success) {
      const entry = generationParsed.data;
      counts.totalGenerations += 1;
      counts[entry.outcome] += 1;
      if (entry.outcome === 'persisted') {
        persistedByKey.set(`${entry.sessionId}:${entry.forMessageID}`, entry);
      }
      continue;
    }

    counts.malformedLines += 1;
  }

  const missed: MissedSuggestionSample[] = [];
  for (const key of outcomeOrder) {
    const outcome = outcomesByKey.get(key);
    if (!outcome) continue;
    counts[outcome.outcome] += 1;
    if (outcome.outcome === 'dismissed' || outcome.outcome === 'overridden' || outcome.outcome === 'accepted_edited') {
      const generation = persistedByKey.get(key);
      missed.push({
        ts: outcome.ts,
        sessionId: outcome.sessionId,
        forMessageID: outcome.forMessageID,
        model: generation?.model ?? null,
        outcome: outcome.outcome,
        assistantTail: generation?.assistantTail ?? '',
        finalSuggestion: generation?.finalSuggestion || outcome.suggestion,
        sentText: outcome.sentText ?? '',
      });
    }
  }

  for (const key of persistedByKey.keys()) {
    if (!outcomesByKey.has(key)) {
      counts.unacted += 1;
    }
  }

  const trackedSuggestions =
    counts.accepted + counts.accepted_edited + counts.dismissed + counts.overridden + counts.unacted;

  const rates: SuggestionReviewRates = {
    persisted: ratio(counts.persisted, counts.totalGenerations),
    empty: ratio(counts.empty, counts.totalGenerations),
    sanitized_out: ratio(counts.sanitized_out, counts.totalGenerations),
    accepted: ratio(counts.accepted, trackedSuggestions),
    accepted_edited: ratio(counts.accepted_edited, trackedSuggestions),
    dismissed: ratio(counts.dismissed, trackedSuggestions),
    overridden: ratio(counts.overridden, trackedSuggestions),
    unacted: ratio(counts.unacted, trackedSuggestions),
  };

  return {
    counts,
    rates,
    recentMissed: recentLimit > 0 ? missed.slice(-recentLimit).reverse() : [],
  };
}

export function formatSuggestionReviewSummary(summary: SuggestionReviewSummary): string {
  const { counts, rates, recentMissed } = summary;
  const lines: string[] = [
    `Session Assist Review (${counts.totalGenerations} generations)`,
    `  Generation: persisted=${counts.persisted} (${formatPercent(rates.persisted)}), empty=${counts.empty} (${formatPercent(rates.empty)}), sanitized_out=${counts.sanitized_out} (${formatPercent(rates.sanitized_out)}), script_mismatch=${counts.script_mismatch}, stale_discarded=${counts.stale_discarded}, disabled=${counts.disabled}`,
    `  Outcomes:   accepted=${counts.accepted} (${formatPercent(rates.accepted)}), accepted_edited=${counts.accepted_edited} (${formatPercent(rates.accepted_edited)}), dismissed=${counts.dismissed} (${formatPercent(rates.dismissed)}), overridden=${counts.overridden} (${formatPercent(rates.overridden)}), unacted=${counts.unacted} (${formatPercent(rates.unacted)})`,
  ];
  if (counts.malformedLines > 0) {
    lines.push(`  Malformed:  ${counts.malformedLines}`);
  }
  if (recentMissed.length === 0) {
    lines.push('', 'Recent missed suggestions: none');
    return lines.join('\n');
  }
  lines.push('', `Recent missed suggestions (${recentMissed.length}, newest first):`);
  for (const item of recentMissed) {
    lines.push(`- [${item.outcome}] ${item.ts} (${item.sessionId} / ${item.forMessageID}${item.model ? ` / ${item.model}` : ''})`);
    if (item.assistantTail) lines.push(`    assistantTail:   ${item.assistantTail}`);
    lines.push(`    finalSuggestion: ${item.finalSuggestion}`);
    if (item.sentText) lines.push(`    sentText:        ${item.sentText}`);
  }
  return lines.join('\n');
}

const resolveDefaultLogPath = (): string => {
  const root = process.env.OPENCHAMBER_USER_CONFIG_ROOT?.trim() || path.join(os.homedir(), '.config', 'openchamber');
  return path.join(root, 'logs', DEFAULT_SUGGESTION_LOG_FILENAME);
};

const runCli = async (args: string[]) => {
  let filePath = resolveDefaultLogPath();
  let recentLimit = DEFAULT_RECENT_LIMIT;
  let asJson = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') {
      asJson = true;
    } else if (arg === '--limit' && args[index + 1]) {
      const parsed = Number(args[index + 1]);
      if (Number.isFinite(parsed) && parsed >= 0) recentLimit = parsed;
      index += 1;
    } else if (arg && !arg.startsWith('--')) {
      filePath = arg;
    }
  }
  let raw = '';
  try {
    raw = await fsPromises.readFile(filePath, 'utf8');
  } catch {
    console.log(`No suggestion log found at ${filePath}`);
    return;
  }
  const summary = summarizeSuggestionLog(raw, { recentLimit });
  console.log(asJson ? JSON.stringify(summary, null, 2) : formatSuggestionReviewSummary(summary));
};

const cliEntry = process.argv[1];
if (cliEntry && path.resolve(cliEntry) === fileURLToPath(import.meta.url)) {
  void runCli(process.argv.slice(2));
}
