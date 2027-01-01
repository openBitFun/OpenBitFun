import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';
import { STRINGS } from '../src/i18n.js';

const source = await readFile(new URL('../ui.js', import.meta.url), 'utf8');
// Execute the production lifecycle functions with a delayed host bridge. No
// model or DOM is needed to reproduce competing topic/session operations.
const functions = source.slice(source.indexOf('async function ensureDeckAgentSession()'), source.indexOf('function deckSlideFileName('))
  + source.slice(source.indexOf('async function newDeck()'), source.indexOf('function addElement('));

function harness() {
  const pending = [];
  const focused = [];
  const saved = [];
  const statuses = [];
  let sequence = 0;
  const host = {
    appDataDir: '/miniapp',
    backend: { ensureSession: (request) => new Promise((resolve, reject) => pending.push({ request, resolve, reject })) },
    chat: { focusSession: async (id) => focused.push(id) },
    log: { error() {} },
  };
  const context = vm.createContext({
    state: { sessionId: 'deck-1', agentSession: {}, generation: {} },
    deckEpoch: 0,
    deckSessionInitialization: null,
    topicChangeInFlight: false,
    runtime: () => host,
    currentDeckProject: () => context.state.agentSession.workspaceSubdir ? {
      workspaceSubdir: context.state.agentSession.workspaceSubdir, runId: 'restored',
    } : null,
    newDeckProject: () => ({ workspaceSubdir: `decks/project-${++sequence}`, runId: `project-${sequence}` }),
    PPT_DESIGN_SKILL_KEY: 'ppt-design',
    clearFocusedDeckAgentSession: async () => focused.push(null),
    saveHistorySnapshot: async () => saved.push(structuredClone(context.state)),
    cancelTrackedBackendRuns: async () => {},
    setBusy() {}, resetGeneration() {}, rerender() {}, syncStylePanelFromState() {},
    setStatus: (message) => statuses.push(message),
    t: (key) => key,
    createInitialState: () => ({ sessionId: `deck-${++sequence}`, agentSession: {}, generation: {} }),
    ensureState: (state) => state,
    persist: async () => {},
  });
  vm.runInContext(functions, context);
  return { context, pending, focused, saved, statuses };
}

test('two initializers for one topic share a single host session', async () => {
  const { context, pending, focused } = harness();
  const first = context.ensureDeckAgentSession();
  const second = context.ensureDeckAgentSession();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].request.sessionId, undefined);
  pending[0].resolve({ sessionId: 'agent-1', created: true });
  assert.deepEqual(await Promise.all([first, second]), ['agent-1', 'agent-1']);
  assert.deepEqual(focused, ['agent-1']);
});

test('a late old-topic initializer cannot replace the new topic binding', async () => {
  const { context, pending, focused } = harness();
  const first = context.ensureDeckAgentSession();
  context.deckEpoch += 1;
  context.state = { sessionId: 'deck-2', agentSession: {} };
  const second = context.ensureDeckAgentSession();
  assert.notEqual(pending[0].request.appDataWorkspace, pending[1].request.appDataWorkspace);
  pending[1].resolve({ sessionId: 'agent-2', created: true });
  await second;
  pending[0].resolve({ sessionId: 'agent-1', created: true });
  assert.equal(await first, null);
  assert.equal(context.state.agentSession.id, 'agent-2');
  assert.deepEqual(focused, ['agent-2']);
});

test('saved topics resume their own session and workspace', async () => {
  const { context, pending, focused } = harness();
  context.state.agentSession = { id: 'saved-agent', workspaceSubdir: 'decks/saved' };
  const resumed = context.ensureDeckAgentSession();
  assert.equal(pending[0].request.sessionId, 'saved-agent');
  assert.equal(pending[0].request.appDataWorkspace, 'decks/saved');
  pending[0].resolve({ sessionId: 'saved-agent', created: false });
  await resumed;
  assert.deepEqual(focused, ['saved-agent']);
});

test('failed or silently replaced historical sessions keep their original pointer', async () => {
  for (const replacement of [false, true]) {
    const { context, pending, focused } = harness();
    context.state.agentSession = { id: 'saved-agent', workspaceSubdir: 'decks/saved' };
    const resumed = context.ensureDeckAgentSession();
    if (replacement) pending[0].resolve({ sessionId: 'empty-replacement', created: true });
    else pending[0].reject(new Error('Host offline'));
    await assert.rejects(resumed);
    assert.equal(context.state.agentSession.id, 'saved-agent');
    assert.equal(pending.length, 1);
    assert.deepEqual(focused, []);
  }
});

test('rapid New topic clicks save the old deck once and bind one fresh conversation', async () => {
  const { context, pending, focused, saved } = harness();
  context.state.agentSession = { id: 'old-agent', workspaceSubdir: 'decks/old' };
  const first = context.newDeck();
  const second = context.newDeck();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pending.length, 1);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].agentSession.id, 'old-agent');
  assert.equal(pending[0].request.sessionId, undefined);
  assert.notEqual(pending[0].request.appDataWorkspace, 'decks/old');
  pending[0].resolve({ sessionId: 'new-agent', created: true });
  await Promise.all([first, second]);
  assert.deepEqual(focused, [null, 'new-agent']);
  assert.equal(context.state.agentSession.id, 'new-agent');
  assert.equal(context.topicChangeInFlight, false);
});

function v2Harness() {
  const bindCalls = [];
  const focused = [];
  const saved = [];
  const statuses = [];
  let sequence = 0;
  let nextBindResult = { status: 'unbound', sessionId: null, workspaceId: 'ws-assistant' };
  const host = {
    appDataDir: '/miniapp',
    chat: {
      bind: async (payload) => {
        bindCalls.push(payload);
        return typeof nextBindResult === 'function' ? nextBindResult(payload) : nextBindResult;
      },
      focusSession: async (id) => focused.push(id),
    },
    log: { error() {} },
  };
  const context = vm.createContext({
    state: { sessionId: 'deck-v2-1', title: '', agentSession: {}, generation: {} },
    deckEpoch: 0,
    deckSessionInitialization: null,
    topicChangeInFlight: false,
    runtime: () => host,
    currentDeckProject: () => context.state.agentSession.workspaceSubdir ? {
      workspaceSubdir: context.state.agentSession.workspaceSubdir, runId: 'restored',
    } : null,
    newDeckProject: () => ({ workspaceSubdir: `decks/project-${++sequence}`, runId: `project-${sequence}` }),
    PPT_DESIGN_SKILL_KEY: 'ppt-design',
    clearFocusedDeckAgentSession: async () => focused.push(null),
    saveHistorySnapshot: async () => saved.push(structuredClone(context.state)),
    cancelTrackedBackendRuns: async () => {},
    setBusy() {}, resetGeneration() {}, rerender() {}, syncStylePanelFromState() {},
    setStatus: (message) => statuses.push(message),
    t: (key) => key,
    createInitialState: () => ({ sessionId: `deck-v2-${++sequence}`, title: '', agentSession: {}, generation: {} }),
    ensureState: (state) => state,
    persist: async () => {},
  });
  vm.runInContext(functions, context);
  return {
    context,
    bindCalls,
    focused,
    saved,
    statuses,
    setBindResult: (val) => { nextBindResult = val; },
  };
}

test('blank topics use the app title in the companion, named decks retain their titles', () => {
  const { context } = v2Harness();
  for (const locale of Object.values(STRINGS)) {
    context.t = (key) => locale[key] || key;
    context.state.title = '';
    assert.equal(context.buildChatBindPayload(null).title, locale.title);
    context.state.title = 'Rainbows';
    assert.equal(context.buildChatBindPayload(null).title, 'Rainbows');
  }
});

test('2.0 chat.bind keeps blank topics unbound without calling legacy focusSession', async () => {
  const { context, bindCalls, focused } = v2Harness();
  const result = await context.ensureDeckAgentSession();
  assert.equal(result, null);
  assert.equal(bindCalls.length, 1);
  assert.equal(bindCalls[0].scopeId, 'deck-v2-1');
  assert.equal(bindCalls[0].sessionId, undefined);
  assert.equal(context.state.agentSession.id, '');
  assert.ok(context.state.agentSession.workspaceSubdir);
  assert.deepEqual(focused, []);
});

test('2.0 chat.bind restores persisted normal sessions and ignores missing/legacy pointers without failing', async () => {
  const { context, bindCalls, focused, setBindResult } = v2Harness();
  context.state.agentSession = { id: 'sess-normal-9', workspaceSubdir: 'decks/saved' };
  setBindResult({ status: 'found', sessionId: 'sess-normal-9', workspaceId: 'ws-assistant' });
  assert.equal(await context.ensureDeckAgentSession(), 'sess-normal-9');
  assert.equal(bindCalls[0].sessionId, 'sess-normal-9');
  assert.equal(context.state.agentSession.id, 'sess-normal-9');

  // Deleted or legacy hidden session degrades cleanly (no throw, deck subdir preserved).
  context.deckEpoch += 1;
  context.state.agentSession = { id: 'legacy-deleted-id', workspaceSubdir: 'decks/saved' };
  setBindResult({ status: 'missing', sessionId: null, workspaceId: 'ws-assistant' });
  assert.equal(await context.ensureDeckAgentSession(), null);
  assert.equal(context.state.agentSession.id, '');
  assert.equal(context.state.agentSession.workspaceSubdir, 'decks/saved');

  // Bogus retired 'normal-session' placeholder is stripped before calling chat.bind.
  context.deckEpoch += 1;
  context.state.agentSession = { id: 'normal-session', workspaceSubdir: 'decks/saved' };
  setBindResult({ status: 'unbound', sessionId: null, workspaceId: 'ws-assistant' });
  await context.ensureDeckAgentSession();
  assert.equal(bindCalls[2].sessionId, undefined);
  assert.deepEqual(focused, []);
});
