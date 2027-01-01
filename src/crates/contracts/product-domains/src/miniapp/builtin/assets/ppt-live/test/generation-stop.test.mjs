import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { JSDOM, VirtualConsole } from 'jsdom';
import { translate as t } from '../src/i18n.js';
import { STORAGE_KEY } from '../src/state.js';

// Exercise the actual composer callback, 2.0 adapter, canvas and saved deck.
async function openDeck(context, saved) {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const { window } = new JSDOM(html, {
    url: 'https://ppt-live.test/', pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
  });
  const globals = {
    window, document: window.document, localStorage: window.localStorage,
    DOMParser: window.DOMParser, Node: window.Node, NodeFilter: window.NodeFilter,
    getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  };
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  context.after(() => {
    window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  if (saved) localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
  let submit;
  let emit;
  const turns = [];
  const cancelled = [];
  window.app = {
    locale: 'zh-CN', appDataDir: '/miniapp',
    chat: {
      bind: async () => ({ status: 'unbound' }),
      onUserMessage: listener => { submit = listener; },
      submitTurn: async ({ turnId }) => {
        const turn = { sessionId: 'chat-1', turnId };
        turns.push(turn);
        return turn;
      },
      cancelTurn: async (sessionId, turnId) => { cancelled.push({ sessionId, turnId }); },
      getTurnText: async () => ({ terminalStatus: 'cancelled' }),
    },
    agent: { onEvent: listener => { emit = listener; } },
    fs: { readFile: async () => JSON.stringify({ outline: [] }) },
  };
  await import(`../ui.js?test=${encodeURIComponent(context.name)}`);
  await flush();
  return {
    turns, cancelled,
    state: () => JSON.parse(localStorage.getItem(STORAGE_KEY)),
    async start() {
      const done = submit({ text: 'Create a presentation' });
      await flush();
      const turn = turns.at(-1);
      assert.ok(turn);
      assert.equal(document.getElementById('statusSpinner').hidden, false);
      return { done, send: (event, payload) => emit({ ...turn, sourceEvent: `agentic://${event}`, ...payload }) };
    },
  };
}

function assertStopped(deck) {
  assert.equal(document.querySelector('.ppt-live').classList.contains('is-generating'), false);
  assert.equal(document.getElementById('statusSpinner').hidden, true);
  assert.equal(document.getElementById('cancelGeneration').hidden, true);
  assert.equal(document.getElementById('statusLine').textContent, t('generationStopped'));
  assert.equal(deck.state().generation.active, false);
  assert.ok(deck.state().generation.steps.every(step => step.status !== 'running'));
}

test('chat cancellation clears the empty stage and a late plan cannot restart it', async context => {
  const deck = await openDeck(context);
  const { done, send } = await deck.start();
  assert.ok(document.querySelector('#slideCanvas .slide-empty-state'));
  let finishRead;
  window.app.fs.readFile = () => new Promise(resolve => { finishRead = resolve; });
  send('tool-event', {
    toolEvent: { eventType: 'Completed', toolName: 'Write', result: { path: 'project.json' } },
  });
  send('dialog-turn-cancelled', { message: 'Stopped by user' });
  await done;
  finishRead(JSON.stringify({ title: 'Late plan', outline: ['Late slide'] }));
  await flush();
  assertStopped(deck);
  assert.ok(document.querySelector('#slideCanvas .welcome-hero'));
  assert.equal(document.getElementById('deckTitle').textContent, t('blankDeckTitle'));
  assert.deepEqual(deck.state().slides, []);
  assert.equal(deck.turns.length, 1);
  assert.deepEqual(deck.cancelled, []);
});

test('a persisted cancellation keeps existing slides and does not cancel the turn again', async context => {
  const html = '<!doctype html><html><body><h1>Existing content</h1></body></html>';
  const deck = await openDeck(context, {
    title: 'Existing deck', outline: ['Existing slide'], slides: [{ title: 'Existing slide', html }],
  });
  const { done } = await deck.start();
  // No terminal event arrived. Move past the ten-second idle threshold for getTurnText.
  const now = Date.now;
  context.mock.method(Date, 'now', () => now() + 11_000);
  await done;
  assertStopped(deck);
  assert.equal(deck.state().title, 'Existing deck');
  assert.equal(deck.state().slides[0].html, html);
  assert.deepEqual(deck.cancelled, []);
});

test('the in-app stop button keeps a progressively published page', async context => {
  const deck = await openDeck(context);
  const { done, send } = await deck.start();
  const html = '<!doctype html><html><body><h1>First page</h1></body></html>';
  window.app.fs.readFile = async path => path.endsWith('project.json')
    ? JSON.stringify({ title: 'Working draft', outline: ['First page'] })
    : html;
  send('tool-event', {
    toolEvent: { eventType: 'Completed', toolName: 'Write', result: { path: 'slides/slide-01.html' } },
  });
  await flush();
  assert.equal(document.getElementById('deckTitle').textContent, 'Working draft');
  document.getElementById('cancelGeneration').click();
  await done;
  await flush();
  assertStopped(deck);
  assert.deepEqual(deck.cancelled, deck.turns);
  assert.equal(deck.state().title, 'Working draft');
  assert.equal(deck.state().slides[0].html, html);
});

test('switching topics releases the old turn without waiting for a cancellation event', async context => {
  const deck = await openDeck(context);
  const first = await deck.start();
  document.getElementById('newDeck').click();
  await first.done;
  await flush();
  assert.deepEqual(deck.cancelled, [deck.turns[0]]);
  const next = await deck.start();
  first.send('dialog-turn-cancelled');
  assert.equal(document.getElementById('statusSpinner').hidden, false);
  next.send('dialog-turn-interrupted');
  await next.done;
  assertStopped(deck);
  assert.equal(deck.turns.length, 2);
});
