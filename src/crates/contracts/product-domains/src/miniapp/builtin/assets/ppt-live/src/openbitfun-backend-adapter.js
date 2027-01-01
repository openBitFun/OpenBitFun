// OpenBitFun backend adapter for PPT Live.
//
// Supports three host generations transparently:
// 1. OpenBitFun 2.0 unified backend-first normal-session chat
//    (`app.chat.bind` + `app.chat.submitTurn` / `cancelTurn` / `getTurnText`).
// 2. Older 2.0 preview hosts (`app.chat.open` + `app.chat.sendMessage`).
// 3. Legacy 1.x hidden-session hosts (`app.agent.ensureSession` / `run` / `cancel` / `turnText`).

import {
  PPT_DESIGN_SKILL_KEY,
  buildAgentPrompt,
} from './agent-prompt.js';

const EVENT_LISTENERS = new Set();
export { PPT_DESIGN_SKILL_KEY };

function emitEvent(event) {
  EVENT_LISTENERS.forEach((listener) => {
    try {
      listener(event);
    } catch {
      // A UI listener must not break the host stream.
    }
  });
}

function installAgentBackend(app) {
  let agentEventsHooked = false;
  const usesV2NormalChat = () =>
    typeof app.chat?.submitTurn === 'function' && typeof app.chat?.bind === 'function';
  const usesLegacyNormalChat = () =>
    !usesV2NormalChat()
    && typeof app.chat?.open === 'function'
    && typeof app.chat?.sendMessage === 'function';
  const ensureAgentEvents = () => {
    if (agentEventsHooked) return;
    agentEventsHooked = true;
    app.agent?.onEvent?.((event) => {
      if (!event || typeof event !== 'object') return;
      emitEvent(event);
    });
  };

  app.backend = {
    protocol: 'files',
    async ensureSession(options = {}) {
      if (usesV2NormalChat()) {
        const sanitizedId = options.sessionId && options.sessionId !== 'normal-session'
          ? options.sessionId
          : undefined;
        const resolved = await app.chat.resolveSession({
          ...(sanitizedId ? { sessionId: sanitizedId } : {}),
          ...(options.scopeId ? { scopeId: options.scopeId } : {}),
        });
        return {
          status: resolved?.status || 'unbound',
          sessionId: resolved?.sessionId || null,
          workspaceId: resolved?.workspaceId || null,
          workspacePath: resolved?.workspacePath || options.deckDir || '',
          isRemoteWorkspace: Boolean(resolved?.isRemoteWorkspace),
          sessionName: resolved?.sessionName || '',
        };
      }
      if (usesLegacyNormalChat()) {
        return {
          status: 'unbound',
          sessionId: options.sessionId || 'normal-session',
          workspacePath: options.deckDir || '',
        };
      }
      if (!app.agent?.ensureSession) {
        throw new Error('PPT Live session initialization is unavailable');
      }
      return app.agent.ensureSession({
        sessionName: 'PPT Live',
        sessionId: options.sessionId,
        appDataWorkspace: options.appDataWorkspace,
      });
    },
    async call(action, input, options = {}) {
      if (action !== 'ppt.generate') {
        throw new Error(`Unsupported PPT Live action: ${action}`);
      }
      ensureAgentEvents();
      const usesNormalChat = usesV2NormalChat() || usesLegacyNormalChat();
      const promptInput = usesNormalChat && options.deckDir
        ? { ...input, deckDir: options.deckDir }
        : input;
      const prompt = buildAgentPrompt(promptInput);
      const displayText = options.displayText || input.instruction;

      let result;
      if (usesV2NormalChat()) {
        const sanitizedId = options.sessionId && options.sessionId !== 'normal-session'
          ? options.sessionId
          : undefined;
        result = await app.chat.submitTurn({
          prompt,
          displayText,
          ...(sanitizedId ? { sessionId: sanitizedId } : {}),
          ...(options.scopeId ? { scopeId: options.scopeId } : {}),
          ...(options.appDataWorkspace ? { workspaceSubdir: options.appDataWorkspace } : {}),
          ...(options.title ? { title: options.title } : {}),
          ...(options.idempotencyKey ? { turnId: options.idempotencyKey } : {}),
          ...(options.imageContexts ? { imageContexts: options.imageContexts } : {}),
        });
      } else if (usesLegacyNormalChat()) {
        result = await app.chat.sendMessage({
          text: prompt,
          displayText,
          imageContexts: options.imageContexts,
        });
      } else {
        result = await app.agent.run(prompt, {
          runId: options.idempotencyKey,
          sessionName: 'PPT Live',
          displayText,
          sessionId: options.sessionId,
          appDataWorkspace: options.appDataWorkspace,
          imageContexts: options.imageContexts,
        });
      }
      if (!result?.sessionId || !result?.turnId) {
        throw new Error('PPT Live agent backend did not return sessionId/turnId');
      }
      return {
        sessionId: result.sessionId,
        turnId: result.turnId,
        actionRunId: result.actionRunId || result.turnId,
        createdSession: Boolean(result.createdSession),
        workspaceId: result.workspaceId || null,
      };
    },
    onEvent(listener) {
      EVENT_LISTENERS.add(listener);
    },
    offEvent(listener) {
      EVENT_LISTENERS.delete(listener);
    },
    async cancel(sessionId, turnId) {
      if (usesV2NormalChat()) {
        if (sessionId) await app.chat.cancelTurn(sessionId, turnId);
        return;
      }
      if (usesLegacyNormalChat()) return;
      await app.agent?.cancel?.(sessionId, turnId);
    },
    async turnText(sessionId, turnId) {
      if (usesV2NormalChat()) {
        if (!sessionId || !turnId) return { text: '', terminalStatus: null };
        const result = await app.chat.getTurnText(sessionId, turnId);
        return {
          text: result?.text || '',
          terminalStatus: result?.terminalStatus ?? null,
        };
      }
      if (usesLegacyNormalChat()) return { text: '' };
      const result = await app.agent?.turnText?.(sessionId, turnId);
      return { text: result?.text || '' };
    },
    async cancelStaleRuns() {
      if (usesV2NormalChat() || usesLegacyNormalChat()) return;
      await app.agent?.cancelStaleRuns?.();
    },
  };
}

export function installOpenBitFunBackendAdapter(app = window.app) {
  if (!app || app.backend?.call) return;
  if (
    app.agent?.run
    || (typeof app.chat?.submitTurn === 'function' && typeof app.chat?.bind === 'function')
    || (typeof app.chat?.open === 'function' && typeof app.chat?.sendMessage === 'function')
  ) {
    installAgentBackend(app);
  }
}
