import fs from 'fs';
import os from 'os';
import path from 'path';
import { OpenCode } from '@opencode/client';
import { readMergedSettingsSync } from '../settings/settings-files.js';
import { isString } from '../shared/guards.js';
import { sessionParentId } from '../session-lineage.js';
import { loadAssistContext, newestContentId } from './context.js';
import { buildAssistPrompt, buildAssistSystemPrompt, sanitizeSuggestion } from './prompt.js';
import type { AssistTargets } from './contracts.js';
import { formatAssistantTail } from './suggestion-log.js';
import type { SuggestionLogEntry, SuggestionLogOutcome } from './suggestion-log.js';
import type { SessionTodo } from '../session-todos/runtime.js';
import type { createSessionLineage } from '../session-lineage.js';
import type { TurnEndInput, TurnNotificationTargets, TurnNotificationVerdict } from '../session-work/runtime.js';
import { fittingChars } from '../small-model/input-budget.js';
import type { describeSmallModel, generateSmallModelText } from '../small-model/index.js';
import type { SessionMetadata } from '../openchamber-sessions/session-metadata-store.js';

export interface SessionAssist {
  recap: string;
  suggestion: string;
  forMessageID: string;
  generatedAt: number;
}

export interface SessionAssistPatch {
  recap?: string;
  suggestion?: string;
  forMessageID: string;
  generatedAt: number;
}

export interface SessionAssistOptions {
  buildOpenCodeUrl: (route: string, query: string) => string;
  getOpenCodeAuthHeaders: () => Record<string, string>;
  getSmallModelService: () => Promise<{
    describeSmallModel: typeof describeSmallModel;
    generateSmallModelText: typeof generateSmallModelText;
  }>;
  getTargets?: () => AssistTargets & Partial<TurnNotificationTargets>;
  quietMs?: number;
  suggestionQuietMs?: number;
  persistSessionAssist?: ((sessionId: string, directory: string | undefined, assist: SessionAssistPatch | null) => void) | null;
  isSessionArchived?: (sessionId: string) => Promise<boolean>;
  evaluateTurn?: ((input: TurnEndInput) => Promise<AssistTargets | null>) | null;
  lineage?: Pick<ReturnType<typeof createSessionLineage>, 'remember' | 'isChild'> | null;
  onPendingChange?: (change: { sessionId: string; directory: string | undefined; pending: boolean }) => void;
  recordSuggestionLog?: ((entry: SuggestionLogEntry) => void | Promise<void>) | null;
  readSessionTodos?: ((sessionId: string, directory: string) => Promise<readonly SessionTodo[] | null> | readonly SessionTodo[] | null) | null;
}

export interface AssistEvent {
  type?: unknown;
  properties?: {
    status?: unknown;
    info?: unknown;
    sessionID?: unknown;
    directory?: unknown;
  } | null;
}

interface EventInfo {
  type?: unknown;
  directory?: unknown;
  role?: unknown;
  sessionID?: unknown;
  time?: unknown;
}

const isEventInfo = (value: unknown): value is EventInfo => Boolean(value && typeof value === 'object');
const isEventProperties = (value: unknown): value is NonNullable<AssistEvent['properties']> => Boolean(value && typeof value === 'object');
const isNumber = (value: unknown): value is number => typeof value === 'number';
const hasCreated = (value: unknown): value is { created?: unknown } => value != null;
interface FailureFields {
  statusCode?: unknown;
  code?: unknown;
  message?: unknown;
  _tag?: unknown;
}
const hasFailureFields = (value: unknown): value is FailureFields => value != null;
const isJsonObject = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value));

interface TimerEntry {
  timer: ReturnType<typeof setTimeout>;
  armedAt: number;
}

interface SessionTimers {
  recap?: TimerEntry;
  suggestion?: TimerEntry;
}

interface PendingRun {
  directory: string;
  armedAt: number;
  allowed: AssistTargets;
}

export const mergeAssistMetadataPatch = (
  current: SessionMetadata | undefined,
  assist: SessionAssistPatch | null,
): SessionMetadata | null => {
  const namespace = isJsonObject(current?.openchamber) ? current.openchamber : null;
  const prev = namespace && isJsonObject(namespace.assist) ? namespace.assist : null;
  if (assist === null) {
    return prev ? { openchamber: { assist: null } } : null;
  }
  if (prev && prev.forMessageID === assist.forMessageID) {
    const nextAssist: SessionAssistPatch = {
      forMessageID: assist.forMessageID,
      generatedAt: assist.generatedAt,
    };
    if (assist.recap !== undefined) nextAssist.recap = assist.recap;
    if (assist.suggestion !== undefined) nextAssist.suggestion = assist.suggestion;
    return { openchamber: { assist: nextAssist } };
  }
  return {
    openchamber: {
      assist: {
        recap: assist.recap ?? '',
        suggestion: assist.suggestion ?? '',
        forMessageID: assist.forMessageID,
        generatedAt: assist.generatedAt,
      },
    },
  };
};

const OPENCHAMBER_SETTINGS_FILE = path.join(
  process.env.OPENCHAMBER_DATA_DIR
    ? path.resolve(process.env.OPENCHAMBER_DATA_DIR)
    : path.join(os.homedir(), '.config', 'openchamber'),
  'settings.json',
);

const getSessionAssistTargets = () => {
  const settings = readMergedSettingsSync({ fs, path, settingsFilePath: OPENCHAMBER_SETTINGS_FILE });
  return {
    recap: settings.sessionRecapEnabled !== false,
    suggestion: settings.sessionSuggestionEnabled !== false,
    workDone: settings.notifyOnWorkDone === true,
    waitingOnYou: settings.notifyOnWaitingOnYou === true,
  };
};

const IDLE_QUIET_MS = 60_000;
const SUGGESTION_QUIET_MS = 0;
const RECAP_CHAR_LIMIT = 320;
const SUGGESTION_CHAR_LIMIT = 500;
const FETCH_TIMEOUT_MS = 5_000;
const GENERATION_TIMEOUT_MS = 120_000;
const TAIL_RECHECK_LIMIT = 8;
const QUIET_FAILURE_CODES = new Set(['context-too-small', 'output-exhausted']);

const describeGenerationFailure = (failure: FailureFields | undefined) => {
  const parts = [];
  const status = Number(failure?.statusCode);
  if (Number.isFinite(status)) parts.push(`status ${status}`);
  const code = isString(failure?.code) ? failure.code.trim() : '';
  if (code) parts.push(`code ${code}`);
  const message = isString(failure?.message) ? failure.message.trim() : '';
  if (message) parts.push(message.replace(/\s+/g, ' ').slice(0, 300));
  const tag = isString(failure?._tag) ? failure._tag.trim() : '';
  if (tag) parts.push(`tag ${tag}`);
  return parts.join(' | ');
};

const extractJsonObject = (value: string | undefined) => {
  const text = String(value ?? '').trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced?.[1] ?? text).trim();
  const start = candidate.indexOf('{');
  if (start < 0) return null;
  for (let end = candidate.length; end > start; end -= 1) {
    if (candidate[end - 1] !== '}') continue;
    try {
      const parsed: unknown = JSON.parse(candidate.slice(start, end));
      if (isJsonObject(parsed)) {
        return parsed;
      }
    } catch {
      continue;
    }
  }
  return null;
};

const extractSessionStatus = (payload: AssistEvent | null | undefined) => {
  if (!payload || payload.type !== 'session.status') return null;
  const properties = isEventProperties(payload.properties) ? payload.properties : {};
  const status = isEventInfo(properties.status) ? properties.status : {};
  const info = isEventInfo(properties.info) ? properties.info : {};
  const sessionId = isString(properties.sessionID) ? properties.sessionID.trim() : '';
  const type = isString(status.type)
    ? status.type.trim()
    : (isString(info.type) ? info.type.trim() : '');
  if (!sessionId || !type) return null;
  const directory = isString(properties.directory) && properties.directory
    ? properties.directory
    : (isString(info.directory) ? info.directory : '');
  return { sessionId, type, directory };
};

const extractUserMessage = (payload: AssistEvent | null | undefined) => {
  if (!payload || payload.type !== 'message.updated') return null;
  const info = payload.properties?.info;
  if (!isEventInfo(info) || info.role !== 'user') return null;
  if (!isString(info.sessionID) || !info.sessionID) return null;
  return {
    sessionId: info.sessionID,
    createdAt: hasCreated(info.time) && isNumber(info.time.created) ? info.time.created : 0,
  };
};

export const createSessionAssistRuntime = ({
  buildOpenCodeUrl,
  getOpenCodeAuthHeaders,
  getSmallModelService,
  getTargets = getSessionAssistTargets,
  quietMs = IDLE_QUIET_MS,
  suggestionQuietMs = SUGGESTION_QUIET_MS,
  persistSessionAssist = null,
  isSessionArchived = async () => false,
  evaluateTurn = null,
  lineage = null,
  onPendingChange = () => {},
  recordSuggestionLog = null,
  readSessionTodos = null,
}: SessionAssistOptions) => {
  const timers = new Map<string, SessionTimers>();
  const gates = new Map<string, { armedAt: number }>();
  const inflight = new Map<string, { controller: AbortController; armedAt: number }>();
  const ready = new Map<string, PendingRun>();
  const persisted = new Map<string, string>();
  const announced = new Map<string, string>();
  let stopped = false;

  const hasActiveTimer = (sessionId: string) => {
    const existing = timers.get(sessionId);
    return Boolean(existing?.recap || existing?.suggestion);
  };

  const earliestArmedAt = (sessionId: string) => {
    const existing = timers.get(sessionId);
    const candidates = [
      existing?.recap?.armedAt,
      existing?.suggestion?.armedAt,
      gates.get(sessionId)?.armedAt,
      inflight.get(sessionId)?.armedAt,
      ready.get(sessionId)?.armedAt,
    ].filter((value): value is number => value !== undefined);
    return candidates.length > 0 ? Math.min(...candidates) : undefined;
  };

  const announce = (sessionId: string, directory = '') => {
    const pending = !stopped && (gates.has(sessionId) || hasActiveTimer(sessionId)
      || inflight.has(sessionId) || ready.has(sessionId));
    if (pending === announced.has(sessionId)) return;
    const announcedDirectory = pending ? directory : announced.get(sessionId);
    if (pending) announced.set(sessionId, directory);
    else announced.delete(sessionId);
    onPendingChange({ sessionId, directory: announcedDirectory, pending });
  };

  const clearTimers = (sessionId: string) => {
    const existing = timers.get(sessionId);
    if (existing) {
      if (existing.recap) clearTimeout(existing.recap.timer);
      if (existing.suggestion) clearTimeout(existing.suggestion.timer);
      timers.delete(sessionId);
    }
  };

  const invalidate = (sessionId: string) => {
    clearTimers(sessionId);
    gates.delete(sessionId);
    ready.delete(sessionId);
    inflight.get(sessionId)?.controller.abort();
    announce(sessionId);
  };

  const retireStored = (sessionId: string, directory: string) => {
    if (!persisted.has(sessionId)) return;
    const storedDirectory = persisted.get(sessionId);
    persisted.delete(sessionId);
    Promise.resolve(persistSessionAssist?.(sessionId, directory || storedDirectory, null))
      .catch(() => console.warn('[session-assist] failed to retire a stale assist'));
  };

  const localSkipNotices = new Set<string>();
  const reportLocalSkip = (providerID: string | undefined, modelID: string | undefined) => {
    const key = `${providerID}/${modelID}`;
    if (localSkipNotices.has(key)) return;
    localSkipNotices.add(key);
    console.log(`[session-assist] skipped: ${key} is served from a local endpoint and is the session's own model, so a side request would evict its prompt cache. Set a different Small Model to get a recap or a suggestion`);
  };

  const generateAssist = async (sessionId: string, directory: string, signal: AbortSignal, allowed: AssistTargets) => {
    const enabledTargets = getTargets();
    const targets = {
      recap: enabledTargets.recap && allowed.recap,
      suggestion: enabledTargets.suggestion && allowed.suggestion,
    };
    if (!targets.recap && !targets.suggestion) return;
    const baseUrl = buildOpenCodeUrl('/', '').replace(/\/$/, '');
    const headers = { ...getOpenCodeAuthHeaders() };
    if (directory) headers['x-opencode-directory'] = encodeURIComponent(directory);
    const client = OpenCode.make({
      baseUrl,
      headers,
    });
    const requestOptions = () => ({ signal: AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]) });
    const checkCurrent = () => {
      signal.throwIfAborted();
      if (buildOpenCodeUrl('/', '').replace(/\/$/, '') !== baseUrl) throw new Error('Session assist runtime changed');
    };
    const session = await client.session.get({ sessionID: sessionId }, requestOptions());
    checkCurrent();
    if (session?.id === sessionId) lineage?.remember(sessionId, sessionParentId(session));
    if (session?.id !== sessionId || sessionParentId(session) || session.revert?.messageID) return;
    if (await isSessionArchived(sessionId)) return;
    const context = await loadAssistContext({
      signal,
      readPage: ({ limit, cursor }: { limit: number; cursor: string | undefined }) => client.message.list(
        { sessionID: sessionId, limit, ...(cursor ? { cursor } : { order: 'desc' }) },
        requestOptions(),
      ),
    });
    checkCurrent();
    if (!context) return;
    const { last, turns } = context;
    const { describeSmallModel, generateSmallModelText } = await getSmallModelService();
    const preferredProviderID = last.providerID;
    const preferredModelID = last.modelID;
    const described = await describeSmallModel({ directory, preferredProviderID, preferredModelID });
    checkCurrent();
    if (!described) return;
    if (described.localEndpoint
      && described.providerID === preferredProviderID
      && described.modelID === preferredModelID) {
      reportLocalSkip(preferredProviderID, preferredModelID);
      return;
    }
    let sessionTodos: readonly SessionTodo[] | null = null;
    if (targets.suggestion && readSessionTodos) {
      const todoDirectory = directory || (isString(session.location?.directory) ? session.location.directory : '');
      try {
        sessionTodos = await readSessionTodos(sessionId, todoDirectory);
      } catch {
        sessionTodos = null;
      }
      checkCurrent();
    }
    const system = buildAssistSystemPrompt(targets);
    const charBudget = described.inputCharBudget - system.length - 512;
    const promptFit = (text: string) => fittingChars({ text, around: system, charBudget, tokenCap: described.inputTokenCap });
    let prompt = buildAssistPrompt(turns, targets, charBudget, sessionTodos);
    if (!prompt) return;
    let fitting = promptFit(prompt.text);
    while (fitting < prompt.text.length) {
      prompt = buildAssistPrompt(turns, targets, fitting, sessionTodos);
      if (!prompt) return;
      fitting = promptFit(prompt.text);
    }
    let generated;
    try {
      generated = await generateSmallModelText({
        prompt: prompt.text, system, directory,
        preferredProviderID, preferredModelID,
        onOverflow: 'error', timeoutMs: GENERATION_TIMEOUT_MS, signal,
      });
    } catch (error) {
      const failure = hasFailureFields(error) ? error : undefined;
      if (!signal.aborted && Number(failure?.statusCode) !== 404 && !(isString(failure?.code) && QUIET_FAILURE_CODES.has(failure.code))) {
        console.warn('[session-assist] generation failed', describeGenerationFailure(failure));
      }
      return;
    }
    checkCurrent();
    const structured = extractJsonObject(generated?.text);
    const rawSuggestion = targets.suggestion && isString(structured?.suggestion) ? structured.suggestion : '';
    let recap = targets.recap && isString(structured?.recap) ? structured.recap.trim().slice(0, RECAP_CHAR_LIMIT) : '';
    let suggestion = targets.suggestion && isString(structured?.suggestion)
      ? sanitizeSuggestion(structured.suggestion, SUGGESTION_CHAR_LIMIT)
      : '';
    let suggestionOutcome: SuggestionLogOutcome | null = null;
    if (targets.suggestion) {
      if (!rawSuggestion.trim()) {
        suggestionOutcome = 'empty';
      } else if (!suggestion) {
        suggestionOutcome = 'sanitized_out';
      }
    }
    const hasCyrillic = (text: string) => /[\u0400-\u04FF]/.test(text);
    const hasCjk = (text: string) => /[\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/.test(text);
    const scriptMismatch = (text: string) => prompt.language && ((hasCyrillic(text) && !hasCyrillic(prompt.language))
      || (hasCjk(text) && !hasCjk(prompt.language)));
    if (recap && scriptMismatch(recap)) recap = '';
    if (suggestion && scriptMismatch(suggestion)) {
      suggestion = '';
      suggestionOutcome = 'script_mismatch';
    }
    const modelRef = (() => {
      const providerID = isString(generated?.providerID)
        ? generated.providerID.trim()
        : isString(described.providerID)
          ? described.providerID.trim()
          : '';
      const modelID = isString(generated?.modelID)
        ? generated.modelID.trim()
        : isString(described.modelID)
          ? described.modelID.trim()
          : '';
      if (providerID && modelID) return `${providerID}/${modelID}`;
      return modelID || providerID || null;
    })();
    const assistantTail = formatAssistantTail(last.text);
    let suggestionLogged = false;
    const emitSuggestionLog = (outcome: SuggestionLogOutcome, finalSuggestion: string) => {
      if (!targets.suggestion || suggestionLogged || !recordSuggestionLog) return;
      suggestionLogged = true;
      void Promise.resolve()
        .then(() => recordSuggestionLog({
          ts: new Date().toISOString(),
          sessionId,
          forMessageID: last.id,
          model: modelRef,
          assistantTail,
          rawSuggestion,
          finalSuggestion,
          outcome,
        }))
        .catch(() => {});
    };
    if (!recap && !suggestion) {
      emitSuggestionLog(suggestionOutcome ?? 'empty', '');
      return;
    }
    try {
      const latestPage = await client.message.list({ sessionID: sessionId, limit: TAIL_RECHECK_LIMIT, order: 'desc' }, requestOptions());
      checkCurrent();
      if (newestContentId(latestPage?.data) !== last.id) {
        emitSuggestionLog(suggestion ? 'stale_discarded' : (suggestionOutcome ?? 'empty'), '');
        return;
      }
      const freshSession = await client.session.get({ sessionID: sessionId }, requestOptions());
      checkCurrent();
      if (freshSession?.id !== sessionId || freshSession.revert?.messageID || freshSession.location?.directory !== session.location?.directory) {
        emitSuggestionLog(suggestion ? 'stale_discarded' : (suggestionOutcome ?? 'empty'), '');
        return;
      }
      if (await isSessionArchived(sessionId)) {
        emitSuggestionLog(suggestion ? 'stale_discarded' : (suggestionOutcome ?? 'empty'), '');
        return;
      }
      checkCurrent();
      const enabled = getTargets();
      if (!enabled.recap || !allowed.recap) recap = '';
      if (!enabled.suggestion || !allowed.suggestion) {
        if (suggestion) suggestionOutcome = 'disabled';
        suggestion = '';
      }
      if (!recap && !suggestion) {
        emitSuggestionLog(suggestionOutcome ?? 'empty', '');
        return;
      }
      const assistPatch: SessionAssistPatch = {
        forMessageID: last.id,
        generatedAt: Date.now(),
      };
      if (recap) assistPatch.recap = recap;
      if (suggestion) assistPatch.suggestion = suggestion;
      await persistSessionAssist?.(sessionId, directory, assistPatch);
      if (signal.aborted) {
        emitSuggestionLog(suggestion ? 'stale_discarded' : (suggestionOutcome ?? 'empty'), '');
        if (!stopped) {
          Promise.resolve(persistSessionAssist?.(sessionId, directory, null))
            .catch(() => console.warn('[session-assist] failed to retire an aborted assist'));
        }
        return;
      }
      emitSuggestionLog(suggestion ? 'persisted' : (suggestionOutcome ?? 'empty'), suggestion);
      persisted.set(sessionId, directory);
    } catch (error) {
      emitSuggestionLog(suggestion ? 'stale_discarded' : (suggestionOutcome ?? 'empty'), '');
      throw error;
    }
  };

  const startGeneration = (sessionId: string, directory: string, armedAt: number, allowed: AssistTargets) => {
    if (stopped) return;
    if (inflight.has(sessionId)) {
      const existingReady = ready.get(sessionId);
      ready.set(sessionId, existingReady && existingReady.armedAt === armedAt
        ? {
            directory,
            armedAt,
            allowed: {
              recap: existingReady.allowed.recap || allowed.recap,
              suggestion: existingReady.allowed.suggestion || allowed.suggestion,
            },
          }
        : { directory, armedAt, allowed });
      return;
    }
    const controller = new AbortController();
    inflight.set(sessionId, { controller, armedAt });
    generateAssist(sessionId, directory, controller.signal, allowed)
      .catch(() => {
        if (!controller.signal.aborted) console.warn('[session-assist] failed to read or save assistance');
      })
      .finally(() => {
        inflight.delete(sessionId);
        const next = ready.get(sessionId);
        if (next) {
          ready.delete(sessionId);
          startGeneration(sessionId, next.directory, next.armedAt, next.allowed);
        }
        announce(sessionId);
      });
  };

  const armTargetTimer = (
    key: 'recap' | 'suggestion',
    delayMs: number,
    sessionId: string,
    directory: string,
    armedAt: number,
    allowed: AssistTargets,
  ) => {
    const entry = timers.get(sessionId) ?? {};
    if (entry[key]) clearTimeout(entry[key].timer);
    const timer = setTimeout(() => {
      const current = timers.get(sessionId);
      if (current) {
        delete current[key];
        if (!current.recap && !current.suggestion) timers.delete(sessionId);
      }
      startGeneration(sessionId, directory, armedAt, allowed);
      announce(sessionId);
    }, delayMs);
    timer.unref?.();
    entry[key] = { timer, armedAt };
    timers.set(sessionId, entry);
  };

  const scheduleTargets = (sessionId: string, directory: string, armedAt: number, enabled: AssistTargets, allowed: AssistTargets) => {
    const wantRecap = enabled.recap && allowed.recap;
    const wantSuggestion = enabled.suggestion && allowed.suggestion;
    if (!wantRecap && !wantSuggestion) {
      announce(sessionId);
      return;
    }
    if (wantRecap && wantSuggestion && suggestionQuietMs >= quietMs) {
      if (quietMs <= 0) startGeneration(sessionId, directory, armedAt, { recap: true, suggestion: true });
      else armTargetTimer('recap', quietMs, sessionId, directory, armedAt, { recap: true, suggestion: true });
      announce(sessionId, directory);
      return;
    }
    if (wantSuggestion) {
      if (suggestionQuietMs <= 0) startGeneration(sessionId, directory, armedAt, { recap: false, suggestion: true });
      else armTargetTimer('suggestion', suggestionQuietMs, sessionId, directory, armedAt, { recap: false, suggestion: true });
    }
    if (wantRecap) {
      if (quietMs <= 0) startGeneration(sessionId, directory, armedAt, { recap: true, suggestion: false });
      else armTargetTimer('recap', quietMs, sessionId, directory, armedAt, { recap: true, suggestion: false });
    }
    announce(sessionId, directory);
  };

  const ALL_FIELDS = { recap: true, suggestion: true };

  const onTurnEnd = (sessionId: string, directory: string, notificationReplyId: string | undefined) => {
    clearTimers(sessionId);
    const armedAt = Date.now();
    const enabled = getTargets();
    const notifications = notificationReplyId ? {
      workDone: enabled.workDone === true,
      waitingOnYou: enabled.waitingOnYou === true,
    } : null;
    const classify = notifications && (notifications.workDone || notifications.waitingOnYou);
    const hasAssist = enabled.recap || enabled.suggestion;
    if (!hasAssist) {
      gates.delete(sessionId);
      announce(sessionId);
      if (!classify) return;
    }
    if (!evaluateTurn) {
      if (hasAssist) scheduleTargets(sessionId, directory, armedAt, enabled, ALL_FIELDS);
      return;
    }
    const gate = { armedAt };
    if (hasAssist) {
      gates.set(sessionId, gate);
      announce(sessionId, directory);
    }
    let verdict: TurnNotificationVerdict | null = null;
    const input: TurnEndInput = { sessionId, directory, assist: { recap: enabled.recap, suggestion: enabled.suggestion } };
    if (classify && notifications) {
      input.notifications = notifications;
      input.notificationReplyId = notificationReplyId;
      input.onVerdict = (result) => { verdict = result; };
    }
    const evaluated = evaluateTurn(input)
      .catch(() => null)
      .then((allowed) => {
        if (stopped || gates.get(sessionId) !== gate) return;
        gates.delete(sessionId);
        scheduleTargets(sessionId, directory, armedAt, getTargets(), allowed ?? ALL_FIELDS);
        return;
      });
    if (classify) return evaluated.then(() => verdict);
  };

  let parkedNoticeLogged = false;
  const processPayload = (payload: AssistEvent | null | undefined, directoryHint = '', notificationReplyId?: string) => {
    if (stopped) return;
    if (!persistSessionAssist) {
      if (!parkedNoticeLogged) {
        parkedNoticeLogged = true;
        console.log('[session-assist] parked: no session metadata store is wired, so a recap could not be saved');
      }
      return;
    }
    const status = extractSessionStatus(payload);
    if (status) {
      if (status.type === 'idle') {
        if (lineage?.isChild(status.sessionId) !== true) return onTurnEnd(status.sessionId, status.directory || directoryHint, notificationReplyId);
      }
      else {
        invalidate(status.sessionId);
        retireStored(status.sessionId, status.directory || directoryHint);
      }
      return;
    }
    const userMessage = extractUserMessage(payload);
    if (userMessage) {
      const since = earliestArmedAt(userMessage.sessionId);
      if (since !== undefined && userMessage.createdAt >= since) invalidate(userMessage.sessionId);
    }
  };

  const stop = () => {
    stopped = true;
    for (const sessionId of timers.keys()) clearTimers(sessionId);
    gates.clear();
    ready.clear();
    for (const { controller } of inflight.values()) controller.abort();
  };
  return { processPayload, stop, hasLiveWork: () => announced.size > 0 };
};
