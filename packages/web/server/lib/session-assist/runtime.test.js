import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSessionAssistRuntime, mergeAssistMetadataPatch } from './runtime.js';
import { ASSISTANT_TAIL_MAX_CHARS, createSuggestionLog, formatAssistantTail } from './suggestion-log.js';
import { mergeMetadataPatch } from '../openchamber-sessions/session-metadata-store.js';
import { createSessionLineage } from '../session-lineage.js';

/**
 * The recap and the suggestion live in OpenChamber's own session metadata
 * store, because OpenCode 2.x accepts session metadata only at create time.
 * `persistSessionAssist` is the seam. What is pinned here is the wiring: no
 * store means no work and no cost, and injecting one turns generation back on.
 *
 * The previous suite drove the whole generation through a fake v1 OpenCode
 * server. It is gone rather than rewritten: every shape it asserted on
 * (`message.parts`, `info.parentID`, `info.summary`, `PATCH /session/{id}`)
 * belongs to v1, so keeping it green would prove nothing about v2. The reader
 * itself is covered by `context.test.js`.
 */

const runtimes = [];
const QUIET_MS = 1;

const makeRuntime = (overrides = {}) => {
  const completions = new Map();
  const completionFor = (sessionId = 'ses_1') => {
    if (!completions.has(sessionId)) completions.set(sessionId, Promise.withResolvers());
    return completions.get(sessionId);
  };
  const buildOpenCodeUrl = vi.fn(() => 'http://127.0.0.1:1/');
  const getOpenCodeAuthHeaders = vi.fn(() => ({}));
  const getSmallModelService = vi.fn(async () => {
    throw new Error('the small model must not be consulted while assist is parked');
  });
  const runtime = createSessionAssistRuntime({
    buildOpenCodeUrl,
    getOpenCodeAuthHeaders,
    getSmallModelService,
    getTargets: () => ({ recap: true, suggestion: true }),
    quietMs: QUIET_MS,
    suggestionQuietMs: overrides.quietMs ?? QUIET_MS,
    ...overrides,
    onPendingChange: (change) => {
      overrides.onPendingChange?.(change);
      if (!change.pending) completionFor(change.sessionId).resolve();
    },
  });
  runtimes.push(runtime);
  return { runtime, buildOpenCodeUrl, getOpenCodeAuthHeaders, getSmallModelService, finished: (sessionId) => completionFor(sessionId).promise };
};

const idle = (sessionId = 'ses_1') => ({
  type: 'session.status',
  properties: { sessionID: sessionId, status: { type: 'idle' } },
});

beforeEach(() => vi.useFakeTimers());

afterEach(() => {
  while (runtimes.length > 0) runtimes.pop().stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('session assist runtime', () => {
  it('does no work and reaches no service while no assist store is injected', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { runtime, buildOpenCodeUrl, getSmallModelService } = makeRuntime();

    runtime.processPayload(idle());
    await vi.advanceTimersByTimeAsync(QUIET_MS);

    expect(buildOpenCodeUrl).not.toHaveBeenCalled();
    expect(getSmallModelService).not.toHaveBeenCalled();
  });

  it('explains itself once, not on every idle session', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { runtime } = makeRuntime();

    runtime.processPayload(idle('ses_1'));
    runtime.processPayload(idle('ses_2'));
    runtime.processPayload(idle('ses_3'));

    const notices = log.mock.calls.filter(([line]) => String(line).includes('[session-assist] parked'));
    expect(notices).toHaveLength(1);
  });

  it('ignores everything after stop', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { runtime } = makeRuntime();

    runtime.stop();
    runtime.processPayload(idle());

    expect(log).not.toHaveBeenCalled();
  });

  it('leaves an archived session alone: no context is loaded and no model is called', async () => {
    const persistSessionAssist = vi.fn(async () => undefined);
    const getSmallModelService = vi.fn(async () => {
      throw new Error('the small model must not be consulted for an archived session');
    });
    const fetchMock = vi.fn(async (input) => {
      const url = new URL(String(input));
      const body = url.pathname === '/api/session/ses_1'
        ? { location: { directory: '/repo' }, data: { id: 'ses_1', location: { directory: '/repo' } } }
        : { location: { directory: '/repo' }, data: { data: [], cursor: null } };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const { runtime, finished } = makeRuntime({
      persistSessionAssist,
      getSmallModelService,
      buildOpenCodeUrl: (fetchPath) => `http://opencode.test${fetchPath}`,
      isSessionArchived: async (sessionId) => sessionId === 'ses_1',
    });

    runtime.processPayload(idle());
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    await finished();

    // The session record was read (that is where the parent/revert checks
    // live), then the archive check stopped everything else.
    expect(fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual(['/api/session/ses_1']);
    expect(getSmallModelService).not.toHaveBeenCalled();
    expect(persistSessionAssist).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('generates and saves an assist for a turn that v2 closed with an idle marker', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const persistSessionAssist = vi.fn(async () => undefined);
    const listLimits = [];
    // Newest first, the way OpenCode serves it: the idle marker sits above
    // the answer, and a model switch the user made afterwards above that.
    const records = [
      { id: 'msg_switch', type: 'model-switched', model: { providerID: 'p', id: 'm' } },
      { id: 'msg_idle', type: 'idle', outcome: 'succeeded' },
      { id: 'msg_a', type: 'assistant', content: [{ type: 'text', text: 'All done.' }], finish: 'stop', time: { completed: 2 }, model: { providerID: 'p', id: 'm' } },
      { id: 'msg_u', type: 'user', text: 'Do the thing' },
    ];
    const fetchMock = vi.fn(async (input) => {
      const url = new URL(String(input));
      let body;
      // `session.get` answers `{ data }`, which the client unwraps; the message
      // page is `{ data, cursor }` and reaches the reader as is.
      if (url.pathname === '/api/session/ses_1') body = { data: { id: 'ses_1', location: { directory: '/repo' } } };
      else if (url.pathname === '/api/session/ses_1/message') {
        listLimits.push(Number(url.searchParams.get('limit')));
        body = { data: records.slice(0, Number(url.searchParams.get('limit'))), cursor: {} };
      } else throw new Error(`unexpected ${url.pathname}`);
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const { runtime, finished } = makeRuntime({
      persistSessionAssist,
      buildOpenCodeUrl: (fetchPath) => `http://opencode.test${fetchPath}`,
      isSessionArchived: async () => false,
      getSmallModelService: async () => ({
        describeSmallModel: async () => ({ inputCharBudget: 20_000, inputTokenCap: null }),
        generateSmallModelText: async () => ({ text: '{"recap":"Did the thing.","suggestion":"Verify it."}' }),
      }),
    });

    runtime.processPayload(idle());
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    await finished();

    expect(persistSessionAssist).toHaveBeenCalledTimes(1);
    expect(persistSessionAssist.mock.calls[0][2]).toMatchObject({ recap: 'Did the thing.', suggestion: 'Verify it.', forMessageID: 'msg_a' });
    // The pre-write re-check must see past the idle marker as well.
    expect(listLimits.at(-1)).toBeGreaterThan(2);

    // A new turn deletes the stored assist, once.
    const busy = { type: 'session.status', properties: { sessionID: 'ses_1', status: { type: 'busy' } } };
    runtime.processPayload(busy);
    runtime.processPayload(busy);
    expect(persistSessionAssist).toHaveBeenCalledTimes(2);
    expect(persistSessionAssist.mock.calls[1][2]).toBeNull();
    vi.unstubAllGlobals();
  });

  // A client keeps a left chat's OpenCode location until its assist is done:
  // the assist reads the session's directory, which would start it again.
  describe('pending announcements', () => {
    const records = [
      { id: 'msg_idle', type: 'idle', outcome: 'succeeded' },
      { id: 'msg_a', type: 'assistant', content: [{ type: 'text', text: 'All done.' }], finish: 'stop', time: { completed: 2 }, model: { providerID: 'p', id: 'm' } },
      { id: 'msg_u', type: 'user', text: 'Do the thing' },
    ];
    const serveSession = () => vi.stubGlobal('fetch', vi.fn(async (input) => {
      const url = new URL(String(input));
      let body;
      if (url.pathname === '/api/session/ses_1') body = { data: { id: 'ses_1', location: { directory: '/chat' } } };
      else if (url.pathname === '/api/session/ses_1/message') body = { data: records.slice(0, Number(url.searchParams.get('limit'))), cursor: {} };
      else throw new Error(`unexpected ${url.pathname}`);
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    const run = (overrides) => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const changes = [];
      const persistSessionAssist = vi.fn(async () => undefined);
      const { runtime, finished } = makeRuntime({
        persistSessionAssist,
        buildOpenCodeUrl: (fetchPath) => `http://opencode.test${fetchPath}`,
        onPendingChange: (change) => changes.push(change),
        getSmallModelService: async () => ({
          describeSmallModel: async () => ({ inputCharBudget: 20_000, inputTokenCap: null }),
          generateSmallModelText: async () => ({ text: '{"recap":"Did the thing.","suggestion":"Verify it."}' }),
        }),
        ...overrides,
      });
      return { runtime, changes, persistSessionAssist, finished };
    };
    afterEach(() => vi.unstubAllGlobals());

    it('announces the wait at the turn end and its end once the assist is written', async () => {
      serveSession();
      const { runtime, changes, persistSessionAssist, finished } = run();

      runtime.processPayload(idle(), '/chat');
      expect(changes).toEqual([{ sessionId: 'ses_1', directory: '/chat', pending: true }]);
      await vi.advanceTimersByTimeAsync(QUIET_MS);
      await finished();

      expect(persistSessionAssist).toHaveBeenCalledTimes(1);
      expect(changes).toEqual([
        { sessionId: 'ses_1', directory: '/chat', pending: true },
        { sessionId: 'ses_1', directory: '/chat', pending: false },
      ]);
    });

    it('announces nothing when the recap and the suggestion are both off', async () => {
      const { runtime, changes } = run({ getTargets: () => ({ recap: false, suggestion: false }) });

      runtime.processPayload(idle(), '/chat');
      await vi.advanceTimersByTimeAsync(QUIET_MS);

      expect(changes).toEqual([]);
    });

    it('ends the wait when the turn-end check rules both fields out', async () => {
      const { runtime, changes, finished } = run({ evaluateTurn: async () => ({ recap: false, suggestion: false }) });

      runtime.processPayload(idle(), '/chat');
      await finished();

      expect(changes.map((change) => change.pending)).toEqual([true, false]);
    });

    it('ends the wait when generation fails', async () => {
      serveSession();
      const { runtime, changes, persistSessionAssist, finished } = run({
        getSmallModelService: async () => ({
          describeSmallModel: async () => ({ inputCharBudget: 20_000, inputTokenCap: null }),
          generateSmallModelText: async () => { throw new Error('provider down'); },
        }),
      });

      runtime.processPayload(idle(), '/chat');
      await vi.advanceTimersByTimeAsync(QUIET_MS);
      await finished();

      expect(persistSessionAssist).not.toHaveBeenCalled();
      expect(changes.map((change) => change.pending)).toEqual([true, false]);
    });

    it('ends the wait when a new turn starts first', async () => {
      const { runtime, changes } = run({ quietMs: 60_000 });

      runtime.processPayload(idle(), '/chat');
      runtime.processPayload({ type: 'session.status', properties: { sessionID: 'ses_1', status: { type: 'busy' } } }, '/chat');

      expect(changes).toEqual([
        { sessionId: 'ses_1', directory: '/chat', pending: true },
        { sessionId: 'ses_1', directory: '/chat', pending: false },
      ]);
    });
  });

  it('discards the result when a new turn starts during the final archive check', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const persistSessionAssist = vi.fn(async () => undefined);
    const records = [
      { id: 'msg_idle', type: 'idle', outcome: 'succeeded' },
      { id: 'msg_a', type: 'assistant', content: [{ type: 'text', text: 'All done.' }], finish: 'stop', time: { completed: 2 }, model: { providerID: 'p', id: 'm' } },
      { id: 'msg_u', type: 'user', text: 'Do the thing' },
    ];
    vi.stubGlobal('fetch', vi.fn(async (input) => {
      const url = new URL(String(input));
      let body;
      if (url.pathname === '/api/session/ses_1') body = { data: { id: 'ses_1', location: { directory: '/repo' } } };
      else if (url.pathname === '/api/session/ses_1/message') body = { data: records.slice(0, Number(url.searchParams.get('limit'))), cursor: {} };
      else throw new Error(`unexpected ${url.pathname}`);
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    // The first archive check answers at once; the one before the write waits
    // until the test has started a new turn.
    let finalCheckStarted;
    const finalCheckReached = new Promise((resolve) => { finalCheckStarted = resolve; });
    let finishFinalCheck;
    const isSessionArchived = vi.fn(async () => {
      if (isSessionArchived.mock.calls.length === 1) return false;
      finalCheckStarted();
      return new Promise((answer) => { finishFinalCheck = () => answer(false); });
    });
    const { runtime, finished } = makeRuntime({
      persistSessionAssist,
      buildOpenCodeUrl: (fetchPath) => `http://opencode.test${fetchPath}`,
      isSessionArchived,
      getSmallModelService: async () => ({
        describeSmallModel: async () => ({ inputCharBudget: 20_000, inputTokenCap: null }),
        generateSmallModelText: async () => ({ text: '{"recap":"Did the thing.","suggestion":"Verify it."}' }),
      }),
    });

    runtime.processPayload(idle());
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    await finalCheckReached;
    runtime.processPayload({ type: 'session.status', properties: { sessionID: 'ses_1', status: { type: 'busy' } } });
    finishFinalCheck();
    await finished();

    expect(isSessionArchived).toHaveBeenCalledTimes(2);
    expect(persistSessionAssist).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it.each([
    ['skips the session model on a local server', { providerID: 'p', modelID: 'm', source: 'session-model', localEndpoint: true }, 0],
    ['skips the session model chosen as Small Model on a local server', { providerID: 'p', modelID: 'm', source: 'settings', localEndpoint: true }, 0],
    ['uses a different small model on a local server', { providerID: 'p', modelID: 'small', source: 'session-provider-small', localEndpoint: true }, 1],
    ['uses the session model on a hosted provider', { providerID: 'p', modelID: 'm', source: 'session-model', localEndpoint: false }, 1],
  ])('%s', async (_name, described, generations) => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const persistSessionAssist = vi.fn(async () => undefined);
    const records = [
      { id: 'msg_idle', type: 'idle', outcome: 'succeeded' },
      { id: 'msg_a', type: 'assistant', content: [{ type: 'text', text: 'All done.' }], finish: 'stop', time: { completed: 2 }, model: { providerID: 'p', id: 'm' } },
      { id: 'msg_u', type: 'user', text: 'Do the thing' },
    ];
    vi.stubGlobal('fetch', vi.fn(async (input) => {
      const url = new URL(String(input));
      let body;
      if (url.pathname === '/api/session/ses_1') body = { data: { id: 'ses_1', location: { directory: '/repo' } } };
      else if (url.pathname === '/api/session/ses_1/message') body = { data: records.slice(0, Number(url.searchParams.get('limit'))), cursor: {} };
      else throw new Error(`unexpected ${url.pathname}`);
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    const describeSmallModel = vi.fn(async () => ({ inputCharBudget: 20_000, inputTokenCap: null, ...described }));
    const generateSmallModelText = vi.fn(async () => ({ text: '{"recap":"Did the thing.","suggestion":""}' }));
    const { runtime, finished } = makeRuntime({
      persistSessionAssist,
      buildOpenCodeUrl: (fetchPath) => `http://opencode.test${fetchPath}`,
      getSmallModelService: async () => ({ describeSmallModel, generateSmallModelText }),
    });

    runtime.processPayload(idle());
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    await finished();

    expect(describeSmallModel).toHaveBeenCalledTimes(1);
    expect(generateSmallModelText).toHaveBeenCalledTimes(generations);
    expect(persistSessionAssist).toHaveBeenCalledTimes(generations);
    vi.unstubAllGlobals();
  });

  it('says once why the session model on a local endpoint was skipped', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const persistSessionAssist = vi.fn(async () => undefined);
    const records = [
      { id: 'msg_idle', type: 'idle', outcome: 'succeeded' },
      { id: 'msg_a', type: 'assistant', content: [{ type: 'text', text: 'All done.' }], finish: 'stop', time: { completed: 2 }, model: { providerID: 'cpa', id: 'm' } },
      { id: 'msg_u', type: 'user', text: 'Do the thing' },
    ];
    vi.stubGlobal('fetch', vi.fn(async (input) => {
      const url = new URL(String(input));
      let body;
      if (url.pathname === '/api/session/ses_1' || url.pathname === '/api/session/ses_2') body = { data: { id: url.pathname.split('/').pop(), location: { directory: '/repo' } } };
      else if (url.pathname.endsWith('/message')) body = { data: records.slice(0, Number(url.searchParams.get('limit'))), cursor: {} };
      else throw new Error(`unexpected ${url.pathname}`);
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    // The reporter's setup: a loopback OpenAI-compatible proxy forwarding to a
    // hosted vendor, so the endpoint looks local to `isLocalModelEndpoint`.
    const describeSmallModel = vi.fn(async () => ({ inputCharBudget: 20_000, inputTokenCap: null, providerID: 'cpa', modelID: 'm', source: 'session-model', localEndpoint: true }));
    const generateSmallModelText = vi.fn(async () => ({ text: '{"recap":"Did the thing.","suggestion":""}' }));
    const { runtime, finished } = makeRuntime({
      persistSessionAssist,
      buildOpenCodeUrl: (fetchPath) => `http://opencode.test${fetchPath}`,
      getSmallModelService: async () => ({ describeSmallModel, generateSmallModelText }),
    });

    runtime.processPayload(idle('ses_1'));
    runtime.processPayload(idle('ses_2'));
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    await Promise.all([finished('ses_1'), finished('ses_2')]);

    expect(describeSmallModel).toHaveBeenCalledTimes(2);
    expect(generateSmallModelText).not.toHaveBeenCalled();
    const notices = log.mock.calls.filter(([line]) => String(line).includes('[session-assist] skipped'));
    expect(notices).toHaveLength(1);
    expect(notices[0][0]).toContain('cpa/m');
    expect(notices[0][0]).toContain('Set a different Small Model');
    vi.unstubAllGlobals();
  });

  it('asks the turn-end gate first and arms nothing when it rules both fields out', async () => {
    const persistSessionAssist = vi.fn(async () => undefined);
    const getSmallModelService = vi.fn(async () => {
      throw new Error('the small model must not be woken');
    });
    const evaluateTurn = vi.fn(async () => ({ recap: false, suggestion: false }));
    const { runtime, buildOpenCodeUrl, finished } = makeRuntime({ persistSessionAssist, getSmallModelService, evaluateTurn });

    runtime.processPayload(idle());
    await finished();

    expect(evaluateTurn).toHaveBeenCalledWith({ sessionId: 'ses_1', directory: '', assist: { recap: true, suggestion: true } });
    expect(buildOpenCodeUrl).not.toHaveBeenCalled();
    expect(getSmallModelService).not.toHaveBeenCalled();
  });

  it('arms nothing for a known subsession: no gate, no timer, no read', async () => {
    const lineage = createSessionLineage();
    lineage.remember('ses_1', 'ses_parent');
    const evaluateTurn = vi.fn(async () => null);
    const { runtime, buildOpenCodeUrl } = makeRuntime({ persistSessionAssist: vi.fn(async () => undefined), evaluateTurn, lineage });

    runtime.processPayload(idle());
    await vi.advanceTimersByTimeAsync(QUIET_MS);

    expect(evaluateTurn).not.toHaveBeenCalled();
    expect(buildOpenCodeUrl).not.toHaveBeenCalled();
  });

  it('drops a gate answer that arrives after the next turn started', async () => {
    const persistSessionAssist = vi.fn(async () => undefined);
    let answer;
    const gateStarted = Promise.withResolvers();
    const evaluateTurn = vi.fn(() => new Promise((resolve) => {
      answer = resolve;
      gateStarted.resolve();
    }));
    const { runtime, buildOpenCodeUrl } = makeRuntime({ persistSessionAssist, evaluateTurn });

    runtime.processPayload(idle());
    await gateStarted.promise;
    runtime.processPayload({ type: 'session.status', properties: { sessionID: 'ses_1', status: { type: 'busy' } } });
    answer({ recap: true, suggestion: true });
    await vi.advanceTimersByTimeAsync(QUIET_MS);

    expect(buildOpenCodeUrl).not.toHaveBeenCalled();
  });

  it('arms generation again as soon as a store is injected', async () => {
    const persistSessionAssist = vi.fn(async () => undefined);
    const getSmallModelService = vi.fn(async () => {
      throw new Error('stop here: the transport is what this test observes');
    });
    const buildOpenCodeUrl = vi.fn(() => 'http://127.0.0.1:1/');
    const { runtime, finished } = makeRuntime({ persistSessionAssist, getSmallModelService, buildOpenCodeUrl });

    vi.spyOn(console, 'warn').mockImplementation(() => {});
    runtime.processPayload(idle());
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    await finished();

    // The idle timer fired and the generation path ran, which is what the gate
    // above suppresses.
    expect(buildOpenCodeUrl).toHaveBeenCalled();
  });

  it('logs the status, code and message of a generation failure', async () => {
    const persistSessionAssist = vi.fn(async () => undefined);
    const records = [
      { id: 'msg_idle', type: 'idle', outcome: 'succeeded' },
      { id: 'msg_a', type: 'assistant', content: [{ type: 'text', text: 'All done.' }], finish: 'stop', time: { completed: 2 }, model: { providerID: 'p', id: 'm' } },
      { id: 'msg_u', type: 'user', text: 'Do the thing' },
    ];
    vi.stubGlobal('fetch', vi.fn(async (input) => {
      const url = new URL(String(input));
      let body;
      if (url.pathname === '/api/session/ses_1') body = { data: { id: 'ses_1', location: { directory: '/repo' } } };
      else if (url.pathname === '/api/session/ses_1/message') body = { data: records.slice(0, Number(url.searchParams.get('limit'))), cursor: {} };
      else throw new Error(`unexpected ${url.pathname}`);
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const failure = Object.assign(new Error('location is not ready'), {
      statusCode: 503,
      code: 'cold-start',
    });
    const { runtime, finished } = makeRuntime({
      persistSessionAssist,
      buildOpenCodeUrl: (fetchPath) => `http://opencode.test${fetchPath}`,
      getSmallModelService: async () => ({
        describeSmallModel: async () => ({ inputCharBudget: 20_000, inputTokenCap: null }),
        generateSmallModelText: async () => { throw failure; },
      }),
    });

    runtime.processPayload(idle());
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    await finished();

    const logged = warn.mock.calls.map((args) => args.join(' ')).find((line) => line.includes('generation failed'));
    expect(logged).toContain('status 503');
    expect(logged).toContain('code cold-start');
    expect(logged).toContain('location is not ready');
    expect(persistSessionAssist).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('keeps the cause of a tagged SDK rejection that is not an Error', async () => {
    // The small-model service rethrows raw SDK rejections untouched. Those are
    // tagged objects, not Errors, so a formatter that reads only
    // `error instanceof Error` would log the bare line this fix removes.
    const persistSessionAssist = vi.fn(async () => undefined);
    const records = [
      { id: 'msg_idle', type: 'idle', outcome: 'succeeded' },
      { id: 'msg_a', type: 'assistant', content: [{ type: 'text', text: 'All done.' }], finish: 'stop', time: { completed: 2 }, model: { providerID: 'p', id: 'm' } },
      { id: 'msg_u', type: 'user', text: 'Do the thing' },
    ];
    vi.stubGlobal('fetch', vi.fn(async (input) => {
      const url = new URL(String(input));
      let body;
      if (url.pathname === '/api/session/ses_1') body = { data: { id: 'ses_1', location: { directory: '/repo' } } };
      else if (url.pathname === '/api/session/ses_1/message') body = { data: records.slice(0, Number(url.searchParams.get('limit'))), cursor: {} };
      else throw new Error(`unexpected ${url.pathname}`);
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { runtime, finished } = makeRuntime({
      persistSessionAssist,
      buildOpenCodeUrl: (fetchPath) => `http://opencode.test${fetchPath}`,
      getSmallModelService: async () => ({
        describeSmallModel: async () => ({ inputCharBudget: 20_000, inputTokenCap: null }),
        generateSmallModelText: async () => {
          throw { _tag: 'ProviderAuthError', message: 'provider rejected the key\nretry later' };
        },
      }),
    });

    runtime.processPayload(idle());
    await vi.advanceTimersByTimeAsync(QUIET_MS);
    await finished();

    const logged = warn.mock.calls.map((args) => args.join(' ')).find((line) => line.includes('generation failed'));
    expect(logged).toContain('provider rejected the key');
    expect(logged).toContain('tag ProviderAuthError');
    // The cause stays one line.
    expect(logged).not.toContain('\n');
    vi.unstubAllGlobals();
  });

  describe('split suggestion and recap timing', () => {
    const records = [
      { id: 'msg_idle', type: 'idle', outcome: 'succeeded' },
      { id: 'msg_a', type: 'assistant', content: [{ type: 'text', text: 'Implemented the fix.' }], finish: 'stop', time: { completed: 2 }, model: { providerID: 'p', id: 'm' } },
      { id: 'msg_u', type: 'user', text: 'Fix it' },
    ];
    const stubSession = () => vi.stubGlobal('fetch', vi.fn(async (input) => {
      const url = new URL(String(input));
      let body;
      if (url.pathname === '/api/session/ses_1') body = { data: { id: 'ses_1', location: { directory: '/repo' } } };
      else if (url.pathname === '/api/session/ses_1/message') body = { data: records.slice(0, Number(url.searchParams.get('limit'))), cursor: {} };
      else throw new Error(`unexpected ${url.pathname}`);
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }));

    afterEach(() => vi.unstubAllGlobals());

    it('generates suggestion immediately at turn end and waits for quietMs before generating recap', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      stubSession();
      let stored = {};
      const persistSessionAssist = vi.fn(async (_id, _dir, patch) => {
        const update = mergeAssistMetadataPatch(stored, patch);
        if (update) stored = mergeMetadataPatch(stored, update);
      });
      const generateSmallModelText = vi.fn(async ({ system }) => {
        if (system.includes('"suggestion"') && !system.includes('"recap"')) {
          return { text: '{"suggestion":"Run the tests\\nnow"}' };
        }
        if (system.includes('"recap"') && !system.includes('"suggestion"')) {
          return { text: '{"recap":"Fixed the bug."}' };
        }
        throw new Error(`unexpected combined prompt: ${system}`);
      });

      const { runtime, finished } = makeRuntime({
        quietMs: 60_000,
        suggestionQuietMs: 0,
        persistSessionAssist,
        buildOpenCodeUrl: (fetchPath) => `http://opencode.test${fetchPath}`,
        getSmallModelService: async () => ({
          describeSmallModel: async () => ({ inputCharBudget: 20_000, inputTokenCap: null }),
          generateSmallModelText,
        }),
      });

      runtime.processPayload(idle());
      // Flush microtasks for immediate suggestion generation without advancing 60s.
      await vi.advanceTimersByTimeAsync(0);

      expect(generateSmallModelText).toHaveBeenCalledTimes(1);
      expect(persistSessionAssist).toHaveBeenCalledTimes(1);
      expect(persistSessionAssist.mock.calls[0][2]).toMatchObject({ suggestion: 'Run the tests now', forMessageID: 'msg_a' });
      expect(persistSessionAssist.mock.calls[0][2].recap).toBeUndefined();
      expect(stored.openchamber.assist).toMatchObject({ recap: '', suggestion: 'Run the tests now', forMessageID: 'msg_a' });

      // Advance the 60s quiet window for recap.
      await vi.advanceTimersByTimeAsync(60_000);
      await finished();

      expect(generateSmallModelText).toHaveBeenCalledTimes(2);
      expect(persistSessionAssist).toHaveBeenCalledTimes(2);
      expect(persistSessionAssist.mock.calls[1][2]).toMatchObject({ recap: 'Fixed the bug.', forMessageID: 'msg_a' });
      expect(persistSessionAssist.mock.calls[1][2].suggestion).toBeUndefined();
      // Merged metadata preserves the earlier suggestion alongside the new recap.
      expect(stored.openchamber.assist).toMatchObject({
        recap: 'Fixed the bug.',
        suggestion: 'Run the tests now',
        forMessageID: 'msg_a',
      });
    });

    it('cancels pending recap and retires persisted suggestion when a new turn starts early', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      stubSession();
      const persistSessionAssist = vi.fn(async () => undefined);
      const generateSmallModelText = vi.fn(async () => ({ text: '{"suggestion":"Run the tests"}' }));

      const { runtime, finished } = makeRuntime({
        quietMs: 60_000,
        suggestionQuietMs: 0,
        persistSessionAssist,
        buildOpenCodeUrl: (fetchPath) => `http://opencode.test${fetchPath}`,
        getSmallModelService: async () => ({
          describeSmallModel: async () => ({ inputCharBudget: 20_000, inputTokenCap: null }),
          generateSmallModelText,
        }),
      });

      runtime.processPayload(idle());
      await vi.advanceTimersByTimeAsync(0);
      expect(persistSessionAssist).toHaveBeenCalledTimes(1);

      runtime.processPayload({ type: 'session.status', properties: { sessionID: 'ses_1', status: { type: 'busy' } } });
      await finished();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(generateSmallModelText).toHaveBeenCalledTimes(1);
      expect(persistSessionAssist).toHaveBeenCalledTimes(2);
      expect(persistSessionAssist.mock.calls[1][2]).toBeNull();
    });

    it('retires an assist write if the session turns busy while persistSessionAssist is in flight', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      stubSession();
      let resolvePersist;
      const persistSessionAssist = vi.fn((_id, _dir, patch) => {
        if (patch !== null) {
          return new Promise((resolve) => { resolvePersist = resolve; });
        }
        return Promise.resolve();
      });

      const { runtime, finished } = makeRuntime({
        quietMs: 60_000,
        suggestionQuietMs: 0,
        persistSessionAssist,
        buildOpenCodeUrl: (fetchPath) => `http://opencode.test${fetchPath}`,
        getSmallModelService: async () => ({
          describeSmallModel: async () => ({ inputCharBudget: 20_000, inputTokenCap: null }),
          generateSmallModelText: async () => ({ text: '{"suggestion":"Run the tests"}' }),
        }),
      });

      runtime.processPayload(idle());
      await vi.advanceTimersByTimeAsync(0);
      expect(persistSessionAssist).toHaveBeenCalledTimes(1);
      expect(persistSessionAssist.mock.calls[0][2]).toMatchObject({ suggestion: 'Run the tests' });

      // New turn starts while the first write is still in flight.
      runtime.processPayload({ type: 'session.status', properties: { sessionID: 'ses_1', status: { type: 'busy' } } });
      resolvePersist();
      await finished();

      expect(persistSessionAssist).toHaveBeenCalledTimes(2);
      expect(persistSessionAssist.mock.calls[1][2]).toBeNull();
    });

    it('discards assistant-voiced suggestion replies and unwraps speaker prefixes before saving', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      stubSession();
      const persistSessionAssist = vi.fn(async () => undefined);
      let reply = '{"suggestion":"Yes, I can do that! Please share the YouTube link."}';

      const { runtime, finished } = makeRuntime({
        quietMs: 60_000,
        suggestionQuietMs: 0,
        persistSessionAssist,
        evaluateTurn: async () => ({ recap: false, suggestion: true }),
        buildOpenCodeUrl: (fetchPath) => `http://opencode.test${fetchPath}`,
        getSmallModelService: async () => ({
          describeSmallModel: async () => ({ inputCharBudget: 20_000, inputTokenCap: null }),
          generateSmallModelText: async () => ({ text: reply }),
        }),
      });

      runtime.processPayload(idle());
      await vi.advanceTimersByTimeAsync(0);
      await finished();
      expect(persistSessionAssist).not.toHaveBeenCalled();

      reply = '{"suggestion":"User: \\"Continue grabbing the English transcript.\\""}';
      runtime.processPayload(idle());
      await vi.advanceTimersByTimeAsync(0);
      await finished();
      expect(persistSessionAssist).toHaveBeenCalledTimes(1);
      expect(persistSessionAssist.mock.calls[0][2]).toMatchObject({
        suggestion: 'Continue grabbing the English transcript.',
        forMessageID: 'msg_a',
      });
    });
  });

  describe('mergeAssistMetadataPatch', () => {
    it('preserves existing suggestion (or its dismissal) when recap arrives for the same turn', () => {
      const withSuggestion = {
        openchamber: { assist: { recap: '', suggestion: 'Run tests', forMessageID: 'msg_2', generatedAt: 100 } },
      };
      expect(mergeAssistMetadataPatch(withSuggestion, { recap: 'Fixed bug.', forMessageID: 'msg_2', generatedAt: 200 })).toEqual({
        openchamber: { assist: { recap: 'Fixed bug.', forMessageID: 'msg_2', generatedAt: 200 } },
      });

      const dismissed = {
        openchamber: { assist: { recap: '', forMessageID: 'msg_2', generatedAt: 100 } },
      };
      const patch = mergeAssistMetadataPatch(dismissed, { recap: 'Fixed bug.', forMessageID: 'msg_2', generatedAt: 200 });
      expect(patch.openchamber.assist.suggestion).toBeUndefined();
    });

    it('clears stale fields from an earlier turn when a new turn writes only one field', () => {
      const priorTurn = {
        openchamber: { assist: { recap: 'Old recap', suggestion: 'Old suggestion', forMessageID: 'msg_1', generatedAt: 100 } },
      };
      expect(mergeAssistMetadataPatch(priorTurn, { suggestion: 'New suggestion', forMessageID: 'msg_2', generatedAt: 300 })).toEqual({
        openchamber: { assist: { recap: '', suggestion: 'New suggestion', forMessageID: 'msg_2', generatedAt: 300 } },
      });
    });

    it('clears existing assist on null and skips writing when already absent', () => {
      expect(mergeAssistMetadataPatch({}, null)).toBeNull();
      expect(mergeAssistMetadataPatch({ openchamber: { assist: { recap: 'R', forMessageID: 'msg_1', generatedAt: 1 } } }, null)).toEqual({
        openchamber: { assist: null },
      });
    });
  });

  describe('createSuggestionLog', () => {
    it('bounds assistantTail to the last 240 characters', () => {
      const prefix = 'a'.repeat(50);
      const tail = 'b'.repeat(ASSISTANT_TAIL_MAX_CHARS);
      expect(formatAssistantTail(`  ${prefix}${tail}  `)).toBe(tail);
      expect(formatAssistantTail('   ')).toBe('');
    });

    it('writes bounded JSONL entries respecting maxEntries and maxBytes', async () => {
      vi.useRealTimers();
      const tempDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'session-assist-log-'));
      try {
        const logPath = path.join(tempDir, 'logs', 'session-assist-suggestions.jsonl');
        const log = createSuggestionLog({
          filePath: logPath,
          maxEntries: 3,
          maxBytes: 480,
          now: () => new Date('2026-12-05T10:00:00.000Z'),
        });

        await Promise.all([
          log.record({
            sessionId: 'ses_1',
            forMessageID: 'msg_1',
            model: 'p/m',
            assistantTail: 'First done.',
            rawSuggestion: 'One',
            finalSuggestion: 'One',
            outcome: 'persisted',
          }),
          log.record({
            sessionId: 'ses_1',
            forMessageID: 'msg_2',
            model: 'p/m',
            assistantTail: 'Second done.',
            rawSuggestion: 'Two',
            finalSuggestion: 'Two',
            outcome: 'persisted',
          }),
          log.record({
            sessionId: 'ses_1',
            forMessageID: 'msg_3',
            model: 'p/m',
            assistantTail: 'Third done.',
            rawSuggestion: '',
            finalSuggestion: '',
            outcome: 'empty',
          }),
        ]);

        let lines = (await fsPromises.readFile(logPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
        expect(lines.length).toBeGreaterThanOrEqual(2);
        expect(lines.at(-1)).toMatchObject({
          ts: '2026-12-05T10:00:00.000Z',
          sessionId: 'ses_1',
          forMessageID: 'msg_3',
          model: 'p/m',
          outcome: 'empty',
        });

        await log.record({
          sessionId: 'ses_1',
          forMessageID: 'msg_4',
          model: 'p/m',
          assistantTail: 'Fourth done.',
          rawSuggestion: 'Four',
          finalSuggestion: 'Four',
          outcome: 'persisted',
        });

        const raw = await fsPromises.readFile(logPath, 'utf8');
        expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(480);
        lines = raw.trim().split('\n').map((line) => JSON.parse(line));
        expect(lines.length).toBeLessThanOrEqual(3);
        expect(lines[0].forMessageID).not.toBe('msg_1');
        expect(lines.at(-1).forMessageID).toBe('msg_4');
      } finally {
        await fsPromises.rm(tempDir, { recursive: true, force: true });
      }
    });

    it('never throws or rejects when filesystem calls fail', async () => {
      const log = createSuggestionLog({
        filePath: '/nonexistent/path/suggestions.jsonl',
        fs: {
          mkdir: async () => { throw new Error('disk full'); },
          readFile: async () => { throw new Error('EACCES'); },
          rename: async () => { throw new Error('rename failed'); },
          writeFile: async () => { throw new Error('write failed'); },
        },
      });

      await expect(log.record({
        sessionId: 'ses_1',
        forMessageID: 'msg_1',
        model: null,
        assistantTail: 'Done.',
        rawSuggestion: '',
        finalSuggestion: '',
        outcome: 'empty',
      })).resolves.toBeUndefined();

      await expect(log.recordOutcome({
        sessionId: 'ses_1',
        forMessageID: 'msg_1',
        suggestion: 'Run tests',
        outcome: 'dismissed',
      })).resolves.toBeUndefined();
    });

    it('appends outcome entries into the same bounded JSONL file and omits sentText for accepted/dismissed', async () => {
      vi.useRealTimers();
      const tempDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'session-assist-outcome-'));
      try {
        const logPath = path.join(tempDir, 'logs', 'session-assist-suggestions.jsonl');
        const log = createSuggestionLog({
          filePath: logPath,
          maxEntries: 10,
          maxBytes: 16 * 1024,
          now: () => new Date('2026-12-05T12:00:00.000Z'),
        });

        await log.record({
          sessionId: 'ses_1',
          forMessageID: 'msg_1',
          model: 'p/m',
          assistantTail: 'Done.',
          rawSuggestion: 'Run tests',
          finalSuggestion: 'Run tests',
          outcome: 'persisted',
        });
        await log.recordOutcome({
          sessionId: 'ses_1',
          forMessageID: 'msg_1',
          suggestion: 'Run tests',
          outcome: 'accepted',
          sentText: 'should be omitted',
        });
        await log.recordOutcome({
          sessionId: 'ses_1',
          forMessageID: 'msg_2',
          suggestion: 'Run tests',
          outcome: 'dismissed',
          sentText: 'should be omitted',
        });
        await log.recordOutcome({
          sessionId: 'ses_1',
          forMessageID: 'msg_3',
          suggestion: 'Run tests',
          outcome: 'accepted_edited',
          sentText: `${'a'.repeat(300)}`,
        });

        const entries = (await fsPromises.readFile(logPath, 'utf8'))
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));

        expect(entries).toHaveLength(4);
        expect(entries[0]).toMatchObject({ kind: 'generation', outcome: 'persisted' });
        expect(entries[1]).toEqual({
          kind: 'outcome',
          ts: '2026-12-05T12:00:00.000Z',
          sessionId: 'ses_1',
          forMessageID: 'msg_1',
          suggestion: 'Run tests',
          outcome: 'accepted',
        });
        expect('sentText' in entries[1]).toBe(false);
        expect('sentText' in entries[2]).toBe(false);
        expect(entries[3]).toMatchObject({
          kind: 'outcome',
          sessionId: 'ses_1',
          forMessageID: 'msg_3',
          outcome: 'accepted_edited',
        });
        expect(entries[3].sentText.length).toBe(240);
      } finally {
        await fsPromises.rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe('suggestion diagnostic logging', () => {
    afterEach(() => vi.unstubAllGlobals());

    const stubChat = (records, sessionDir = '/repo') => vi.stubGlobal('fetch', vi.fn(async (input) => {
      const url = new URL(String(input));
      let body;
      if (url.pathname === '/api/session/ses_1') body = { data: { id: 'ses_1', location: { directory: sessionDir } } };
      else if (url.pathname === '/api/session/ses_1/message') body = { data: records.slice(0, Number(url.searchParams.get('limit'))), cursor: {} };
      else throw new Error(`unexpected ${url.pathname}`);
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }));

    it.each([
      {
        name: 'persisted',
        reply: '{"suggestion":"  \\"Run the tests.\\"  "}',
        expectedOutcome: 'persisted',
        expectedRaw: '  "Run the tests."  ',
        expectedFinal: 'Run the tests.',
      },
      {
        name: 'empty',
        reply: '{"suggestion":""}',
        expectedOutcome: 'empty',
        expectedRaw: '',
        expectedFinal: '',
      },
      {
        name: 'sanitized_out',
        reply: '{"suggestion":"Yes, I can do that!"}',
        expectedOutcome: 'sanitized_out',
        expectedRaw: 'Yes, I can do that!',
        expectedFinal: '',
      },
      {
        name: 'script_mismatch',
        reply: '{"suggestion":"Запустите тесты"}',
        expectedOutcome: 'script_mismatch',
        expectedRaw: 'Запустите тесты',
        expectedFinal: '',
      },
    ])('logs $name outcome with expected metadata', async ({ reply, expectedOutcome, expectedRaw, expectedFinal }) => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const longTail = `${'x'.repeat(300)}tail-marker`;
      stubChat([
        { id: 'msg_idle', type: 'idle', outcome: 'succeeded' },
        { id: 'msg_a', type: 'assistant', content: [{ type: 'text', text: longTail }], finish: 'stop', time: { completed: 2 }, model: { providerID: 'p', id: 'm' } },
        { id: 'msg_u', type: 'user', text: 'Please check this.' },
      ]);
      const recordSuggestionLog = vi.fn(async () => {});
      const persistSessionAssist = vi.fn(async () => undefined);

      const { runtime, finished } = makeRuntime({
        quietMs: 60_000,
        suggestionQuietMs: 0,
        persistSessionAssist,
        recordSuggestionLog,
        evaluateTurn: async () => ({ recap: false, suggestion: true }),
        buildOpenCodeUrl: (fetchPath) => `http://opencode.test${fetchPath}`,
        getSmallModelService: async () => ({
          describeSmallModel: async () => ({ inputCharBudget: 20_000, inputTokenCap: null, providerID: 'small-p', modelID: 'small-m' }),
          generateSmallModelText: async () => ({ text: reply, providerID: 'small-p', modelID: 'small-m', source: 'settings' }),
        }),
      });

      runtime.processPayload(idle());
      await vi.advanceTimersByTimeAsync(0);
      await finished();
      await Promise.resolve();

      expect(recordSuggestionLog).toHaveBeenCalledTimes(1);
      const entry = recordSuggestionLog.mock.calls[0][0];
      expect(entry.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(entry).toMatchObject({
        sessionId: 'ses_1',
        forMessageID: 'msg_a',
        model: 'small-p/small-m',
        rawSuggestion: expectedRaw,
        finalSuggestion: expectedFinal,
        outcome: expectedOutcome,
      });
      expect(entry.assistantTail.length).toBe(ASSISTANT_TAIL_MAX_CHARS);
      expect(entry.assistantTail.endsWith('tail-marker')).toBe(true);
    });

    it('logs stale_discarded when session messages advance before persist and disabled when turned off', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      let messageCalls = 0;
      const baseRecords = [
        { id: 'msg_idle', type: 'idle', outcome: 'succeeded' },
        { id: 'msg_a', type: 'assistant', content: [{ type: 'text', text: 'Finished step.' }], finish: 'stop', time: { completed: 2 }, model: { providerID: 'p', id: 'm' } },
        { id: 'msg_u', type: 'user', text: 'Continue.' },
      ];
      vi.stubGlobal('fetch', vi.fn(async (input) => {
        const url = new URL(String(input));
        let body;
        if (url.pathname === '/api/session/ses_1') body = { data: { id: 'ses_1', location: { directory: '/repo' } } };
        else if (url.pathname === '/api/session/ses_1/message') {
          messageCalls += 1;
          const rows = messageCalls > 1
            ? [{ id: 'msg_newer', type: 'user', text: 'Wait' }, ...baseRecords]
            : baseRecords;
          body = { data: rows.slice(0, Number(url.searchParams.get('limit'))), cursor: {} };
        } else throw new Error(`unexpected ${url.pathname}`);
        return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
      }));

      const recordSuggestionLog = vi.fn(async () => {});
      const persistSessionAssist = vi.fn(async () => undefined);
      let targets = { recap: false, suggestion: true };

      const staleRuntime = makeRuntime({
        quietMs: 60_000,
        suggestionQuietMs: 0,
        persistSessionAssist,
        recordSuggestionLog,
        getTargets: () => targets,
        evaluateTurn: async () => ({ recap: false, suggestion: true }),
        buildOpenCodeUrl: (fetchPath) => `http://opencode.test${fetchPath}`,
        getSmallModelService: async () => ({
          describeSmallModel: async () => ({ inputCharBudget: 20_000, inputTokenCap: null }),
          generateSmallModelText: async () => ({ text: '{"suggestion":"Run tests"}' }),
        }),
      });

      staleRuntime.runtime.processPayload(idle());
      await vi.advanceTimersByTimeAsync(0);
      await staleRuntime.finished();
      await Promise.resolve();

      expect(persistSessionAssist).not.toHaveBeenCalled();
      expect(recordSuggestionLog).toHaveBeenCalledWith(expect.objectContaining({
        outcome: 'stale_discarded',
        rawSuggestion: 'Run tests',
        finalSuggestion: '',
      }));

      vi.unstubAllGlobals();
      stubChat(baseRecords);
      targets = { recap: true, suggestion: true };
      const disabledLog = vi.fn(async () => {});
      const disabledRuntime = makeRuntime({
        quietMs: 60_000,
        suggestionQuietMs: 0,
        persistSessionAssist,
        recordSuggestionLog: disabledLog,
        getTargets: () => targets,
        evaluateTurn: async () => ({ recap: false, suggestion: true }),
        buildOpenCodeUrl: (fetchPath) => `http://opencode.test${fetchPath}`,
        getSmallModelService: async () => ({
          describeSmallModel: async () => ({ inputCharBudget: 20_000, inputTokenCap: null }),
          generateSmallModelText: async () => {
            targets = { recap: true, suggestion: false };
            return { text: '{"suggestion":"Run tests"}' };
          },
        }),
      });

      disabledRuntime.runtime.processPayload(idle());
      await vi.advanceTimersByTimeAsync(0);
      await disabledRuntime.finished();
      await Promise.resolve();

      expect(disabledLog).toHaveBeenCalledWith(expect.objectContaining({
        outcome: 'disabled',
        rawSuggestion: 'Run tests',
        finalSuggestion: '',
      }));
    });

    it('skips suggestion logging on recap-only runs and never fails when the logger rejects', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      stubChat([
        { id: 'msg_idle', type: 'idle', outcome: 'succeeded' },
        { id: 'msg_a', type: 'assistant', content: [{ type: 'text', text: 'Done.' }], finish: 'stop', time: { completed: 2 }, model: { providerID: 'p', id: 'm' } },
        { id: 'msg_u', type: 'user', text: 'Check' },
      ]);
      const recapOnlyLog = vi.fn(async () => {});
      const persistSessionAssist = vi.fn(async () => undefined);

      const recapRuntime = makeRuntime({
        quietMs: 0,
        suggestionQuietMs: 60_000,
        persistSessionAssist,
        recordSuggestionLog: recapOnlyLog,
        getTargets: () => ({ recap: true, suggestion: false }),
        buildOpenCodeUrl: (fetchPath) => `http://opencode.test${fetchPath}`,
        getSmallModelService: async () => ({
          describeSmallModel: async () => ({ inputCharBudget: 20_000, inputTokenCap: null }),
          generateSmallModelText: async () => ({ text: '{"recap":"Checked status."}' }),
        }),
      });

      recapRuntime.runtime.processPayload(idle());
      await vi.advanceTimersByTimeAsync(0);
      await recapRuntime.finished();
      await Promise.resolve();

      expect(persistSessionAssist).toHaveBeenCalledTimes(1);
      expect(recapOnlyLog).not.toHaveBeenCalled();

      const failingRuntime = makeRuntime({
        quietMs: 60_000,
        suggestionQuietMs: 0,
        persistSessionAssist,
        recordSuggestionLog: async () => { throw new Error('log write failed'); },
        evaluateTurn: async () => ({ recap: false, suggestion: true }),
        buildOpenCodeUrl: (fetchPath) => `http://opencode.test${fetchPath}`,
        getSmallModelService: async () => ({
          describeSmallModel: async () => ({ inputCharBudget: 20_000, inputTokenCap: null }),
          generateSmallModelText: async () => ({ text: '{"suggestion":"Run tests"}' }),
        }),
      });

      failingRuntime.runtime.processPayload(idle());
      await vi.advanceTimersByTimeAsync(0);
      await failingRuntime.finished();
      await Promise.resolve();

      expect(persistSessionAssist).toHaveBeenCalledTimes(2);
    });
  });

  describe('session todos integration', () => {
    afterEach(() => vi.unstubAllGlobals());

    const stubChat = () => vi.stubGlobal('fetch', vi.fn(async (input) => {
      const url = new URL(String(input));
      const records = [
        { id: 'msg_idle', type: 'idle', outcome: 'succeeded' },
        { id: 'msg_a', type: 'assistant', content: [{ type: 'text', text: 'Paused after step 1.' }], finish: 'stop', time: { completed: 2 }, model: { providerID: 'p', id: 'm' } },
        { id: 'msg_u', type: 'user', text: 'Work through the checklist.' },
      ];
      let body;
      if (url.pathname === '/api/session/ses_1') body = { data: { id: 'ses_1', location: { directory: '/repo' } } };
      else if (url.pathname === '/api/session/ses_1/message') body = { data: records.slice(0, Number(url.searchParams.get('limit'))), cursor: {} };
      else throw new Error(`unexpected ${url.pathname}`);
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }));

    it('includes current session todos in suggestion prompts and skips reading for recap-only runs', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      stubChat();
      const persistSessionAssist = vi.fn(async () => undefined);
      const readSessionTodos = vi.fn(() => [
        { content: 'Finish wiring handler', status: 'in_progress' },
        { content: 'Run tests', status: 'pending' },
      ]);
      const generateSmallModelText = vi.fn(async () => ({ text: '{"suggestion":"Continue wiring the handler."}' }));

      const suggestionRuntime = makeRuntime({
        quietMs: 60_000,
        suggestionQuietMs: 0,
        persistSessionAssist,
        readSessionTodos,
        evaluateTurn: async () => ({ recap: false, suggestion: true }),
        buildOpenCodeUrl: (fetchPath) => `http://opencode.test${fetchPath}`,
        getSmallModelService: async () => ({
          describeSmallModel: async () => ({ inputCharBudget: 20_000, inputTokenCap: null }),
          generateSmallModelText,
        }),
      });

      suggestionRuntime.runtime.processPayload(idle());
      await vi.advanceTimersByTimeAsync(0);
      await suggestionRuntime.finished();

      expect(readSessionTodos).toHaveBeenCalledWith('ses_1', '/repo');
      expect(generateSmallModelText.mock.calls[0][0].prompt).toContain('Current session todo list (1 in progress, 1 pending):');
      expect(generateSmallModelText.mock.calls[0][0].prompt).toContain('- [in progress] Finish wiring handler');

      readSessionTodos.mockClear();
      generateSmallModelText.mockClear();

      const recapRuntime = makeRuntime({
        quietMs: 0,
        suggestionQuietMs: 60_000,
        persistSessionAssist,
        readSessionTodos,
        getTargets: () => ({ recap: true, suggestion: false }),
        buildOpenCodeUrl: (fetchPath) => `http://opencode.test${fetchPath}`,
        getSmallModelService: async () => ({
          describeSmallModel: async () => ({ inputCharBudget: 20_000, inputTokenCap: null }),
          generateSmallModelText: async () => ({ text: '{"recap":"Completed step 1."}' }),
        }),
      });

      recapRuntime.runtime.processPayload(idle());
      await vi.advanceTimersByTimeAsync(0);
      await recapRuntime.finished();

      expect(readSessionTodos).not.toHaveBeenCalled();
    });

    it('degrades gracefully when readSessionTodos returns null or throws', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      stubChat();
      const persistSessionAssist = vi.fn(async () => undefined);
      const generateSmallModelText = vi.fn(async () => ({ text: '{"suggestion":"Run tests"}' }));

      const nullRuntime = makeRuntime({
        quietMs: 60_000,
        suggestionQuietMs: 0,
        persistSessionAssist,
        readSessionTodos: () => null,
        evaluateTurn: async () => ({ recap: false, suggestion: true }),
        buildOpenCodeUrl: (fetchPath) => `http://opencode.test${fetchPath}`,
        getSmallModelService: async () => ({
          describeSmallModel: async () => ({ inputCharBudget: 20_000, inputTokenCap: null }),
          generateSmallModelText,
        }),
      });

      nullRuntime.runtime.processPayload(idle());
      await vi.advanceTimersByTimeAsync(0);
      await nullRuntime.finished();
      expect(persistSessionAssist).toHaveBeenCalledTimes(1);
      expect(generateSmallModelText.mock.calls[0][0].prompt).not.toContain('Current session todo list');

      const throwingRuntime = makeRuntime({
        quietMs: 60_000,
        suggestionQuietMs: 0,
        persistSessionAssist,
        readSessionTodos: async () => { throw new Error('todo store unavailable'); },
        evaluateTurn: async () => ({ recap: false, suggestion: true }),
        buildOpenCodeUrl: (fetchPath) => `http://opencode.test${fetchPath}`,
        getSmallModelService: async () => ({
          describeSmallModel: async () => ({ inputCharBudget: 20_000, inputTokenCap: null }),
          generateSmallModelText,
        }),
      });

      throwingRuntime.runtime.processPayload(idle());
      await vi.advanceTimersByTimeAsync(0);
      await throwingRuntime.finished();
      expect(persistSessionAssist).toHaveBeenCalledTimes(2);
      expect(persistSessionAssist.mock.calls[1][2]).toMatchObject({ suggestion: 'Run tests' });
    });
  });
});
