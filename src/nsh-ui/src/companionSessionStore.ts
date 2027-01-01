// Independent session state and turn execution for the MiniApp Companion
// Floating Chat (Pane 2).
//
// Completely decoupled from the main window's Primary (Pane 0) and Split
// (Pane 1) panes: opening, binding, switching topics, or chatting inside a
// MiniApp's floating companion window NEVER mutates the main window's active
// workspace, active session, or transcript.

import { batch, computed, signal, untracked } from "nsh";
import {
  createSession,
  getSessionTranscriptView,
  type SubmitUserMessageResult,
  type TranscriptTurnView,
  type WorkspaceRecord,
} from "./api";
import type { FileAttachment, ImageAttachment } from "./attachmentStore";
import { fleetActive } from "./bridge";
import { companionComposerDraft } from "./composerDraftStore";
import { companionExternalHistory } from "./externalSessionHistory";
import { fleetSessionRow, fleetWorkspaceByKey } from "./fleetStore";
import { isCommandUnavailable } from "./hostCommands";
import { tr } from "./i18n";
import { reconcilePlanBuildTurns } from "./planBuildStore";
import { hydratePromptSuggestionFromTranscript } from "./promptSuggestionStore";
import { mergeSessionReferences, sessionReferenceKey, type SessionReferenceCandidate, type SessionReferenceDraft } from "./sessionReferences";
import {
  activeWorkspaceId,
  chosenAgentType,
  clearCompanionStreamedText,
  companionChatOpen,
  companionSessionDevice,
  companionSessionId,
  companionSessionKey,
  companionWorkspaceId,
  createClientTurnId,
  deviceContext,
  notifyCompanionRunningTurn,
  notifyCompanionSessionSwitch,
  notifySessionCreated,
  refreshCreatedSessionRow,
  refreshSessionsSilently,
  registerCompanionPaneBridge,
  rememberSubagentSession,
  rememberWorkspaceSessionSummaries,
  runningTurns,
  runStep,
  sessionKey,
  sessionSummaryOnDevice,
  stopSessionTurn,
  submitSessionTurn,
  workspaces,
  type PendingTurnState,
  type SendTurnOptions,
  type SessionTurnSlot,
} from "./state";
import { reconcileSteeringBubbles } from "./steeringBubbles";
import { noteTranscriptSource } from "./toolDetailStore";
import { createTranscriptWindow } from "./transcript/windowStore";
import { loadQuestionMailbox } from "./userQuestionStore";

export interface CompanionCreatedSession {
  sessionId: string;
  deviceId: string;
  workspaceId: string;
  workspacePath?: string;
  sessionName?: string;
}

type CompanionSessionCreator = (displayText?: string) => Promise<CompanionCreatedSession | null>;
let companionSessionCreator: CompanionSessionCreator | null = null;

/** Wires lazy bound-session creation from `miniAppChatBridge` without circular imports. */
export function registerCompanionSessionCreator(creator: CompanionSessionCreator | null): void {
  companionSessionCreator = creator;
}

/** Workspace path reported by the MiniApp's owning device (even when not open in main window). */
export const companionResolvedWorkspacePath = signal("");
/** Set when a historical topic's saved `sessionId` was deleted or was an old 1.x hidden session. */
export const companionMissingSessionNotice = signal(false);

function companionRouteOptions(deviceId?: string): { target: string } | undefined {
  const device = deviceId ?? companionSessionDevice();
  return fleetActive() && device ? { target: device } : undefined;
}

function resolveCompanionWorkspaceId(sessionId: string, deviceId: string): string | null {
  const explicit = untracked(companionWorkspaceId);
  if (explicit) return explicit;
  const row = sessionSummaryOnDevice(sessionId, deviceId);
  if (row?.workspaceId) return row.workspaceId;
  if (fleetActive()) {
    const fleetRow = fleetSessionRow(deviceId, sessionId);
    if (fleetRow?.workspaceId) return fleetRow.workspaceId;
  }
  return untracked(activeWorkspaceId);
}

const companionTranscriptWindow = createTranscriptWindow({
  getSessionKey: () => companionSessionKey(),
  getSessionId: () => companionSessionId(),
  getDeviceId: () => companionSessionDevice(),
  isActive: () => untracked(companionChatOpen),
  resolveWorkspaceId: resolveCompanionWorkspaceId,
  hasActiveTurn: (sessionId, key) => {
    if (untracked(runningTurns)[key]) return true;
    const pending = untracked(companionPendingTurnState);
    return Boolean(pending && matchesCompanionPending(pending, sessionId, key));
  },
  fetchView: ({ sessionId, workspaceId, deviceId, limit, cursor, beforeTurnIndex, refreshExternalHistory }) =>
    getSessionTranscriptView(sessionId, workspaceId, limit, cursor, beforeTurnIndex, {
      ...(companionRouteOptions(deviceId) ?? {}),
      refreshExternalHistory,
    }),
  runTailStep: (step, options) =>
    runStep(step, options?.silent ? { trackBusy: false, clearError: false } : undefined),
  isMissingTranscriptCommand: error => isCommandUnavailable(error, "get_session_transcript_view"),
  outdatedHostMessage: () => tr("sessions.transcriptHostOutdated"),
  onTurnsReceived: (turns, meta) => {
    noteTranscriptSource(turns, meta);
    if (!meta.isBeforePage) {
      reconcilePlanBuildTurns(sessionKey(meta.sessionId, meta.deviceId), turns);
    }
  },
  beginMetadataRead: () => () => true,
  onTailCommit: ({ sessionId, key, deviceId, view, turns, customOnCommit }) => {
    reconcileSteeringBubbles(key, turns);
    if (view.isSubagent) rememberSubagentSession(key);
    companionExternalHistory.update(key, view.externalHistory);
    if (customOnCommit) {
      customOnCommit(turns);
    } else {
      reconcileCompanionPendingWithPersisted(sessionId, turns, key);
    }
    hydratePromptSuggestionFromTranscript(
      sessionId,
      view.runningTurn?.activeTurnId ? null : view.promptSuggestion,
      turns[turns.length - 1],
      deviceId,
    );
  },
  afterTailCommit: ({ sessionId, key, deviceId, view }) => {
    if (view.runningTurn?.activeTurnId) {
      notifyCompanionRunningTurn(sessionId, deviceId, view.runningTurn);
    } else {
      notifyCompanionRunningTurn(sessionId, deviceId, null);
      const staleTurn = runningTurns()[key];
      const pending = companionPendingTurnState();
      const optimisticStart =
        pending &&
        matchesCompanionPending(pending, sessionId, key) &&
        (!pending.turnId || pending.turnId === staleTurn);
      if (staleTurn && !optimisticStart) {
        runningTurns.update(current => {
          if (current[key] !== staleTurn) return current;
          const next = { ...current };
          delete next[key];
          return next;
        });
      }
    }
  },
});

export const companionTurns = companionTranscriptWindow.turns;
export const companionTurnsLoading = companionTranscriptWindow.loading;
export const companionLoadingEarlierTurns = companionTranscriptWindow.loadingEarlier;
export const companionTranscriptNotice = companionTranscriptWindow.notice;
export const companionTurnError = signal("");
export const companionSendNotice = signal("");
export const companionPendingTurnState = signal<PendingTurnState | null>(null);
export const companionComposerText = companionComposerDraft.text;
export const companionImageAttachments = companionComposerDraft.images;
export const companionFileAttachments = companionComposerDraft.files;
export const companionSessionReferences = companionComposerDraft.references;
export const stoppingCompanionTurn = signal(false);

export function registerCompanionAutoBackfillGuard(guard: (() => boolean) | null): void {
  companionTranscriptWindow.setAutoBackfillGuard(guard);
}

export function resumeCompanionAutoBackfill(options?: { onlyIfPaused?: boolean }): void {
  companionTranscriptWindow.resumeAutoBackfillIfNeeded(options);
}

export function canLoadCompanionEarlierTurnsNow(options?: { force?: boolean }): boolean {
  return companionTranscriptWindow.canLoadEarlierNow(options);
}

export const companionRunningTurnId = computed<string | null>(() => {
  const key = companionSessionKey();
  return key ? (runningTurns()[key] ?? null) : null;
});

export const companionSessionSummary = computed(() =>
  sessionSummaryOnDevice(companionSessionId(), companionSessionDevice()),
);

export const companionWorkspaceRecord = computed<WorkspaceRecord | null>(() => {
  const wsId = companionWorkspaceId();
  const dev = companionSessionDevice() || deviceContext();
  if (wsId && fleetActive()) {
    const row = fleetWorkspaceByKey({ deviceId: dev, workspaceId: wsId });
    if (row) {
      return {
        id: row.workspaceId,
        deviceId: dev,
        name: row.name,
        rootPath: row.rootPath,
        workspaceKind: row.kind === "remote_ssh" ? "remote" : row.kind,
        ...(row.sshHost ? { sshHost: row.sshHost } : {}),
        ...(row.connectionId ? { connectionId: row.connectionId } : {}),
        ...(row.connectionName ? { connectionName: row.connectionName } : {}),
      };
    }
  }
  if (wsId) {
    const found = workspaces().find(item => item.id === wsId);
    if (found) return found;
  }
  const fallbackPath = companionResolvedWorkspacePath();
  if (wsId && fallbackPath) {
    const parts = fallbackPath.split(/[\\/]/).filter(Boolean);
    return {
      id: wsId,
      ...(dev ? { deviceId: dev } : {}),
      name: parts[parts.length - 1] || wsId,
      rootPath: fallbackPath,
      workspaceKind: "assistant",
    };
  }
  return null;
});

export const companionWorkspaceName = computed<string>(() => {
  const ws = companionWorkspaceRecord();
  if (ws?.name) return ws.name;
  const root = ws?.rootPath ?? companionResolvedWorkspacePath();
  if (root) {
    const parts = root.split(/[\\/]/).filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1]!;
  }
  return "";
});

export const companionWorkspaceRoot = computed<string>(
  () => companionWorkspaceRecord()?.rootPath ?? companionResolvedWorkspacePath(),
);

export const companionSessionTitle = computed<string>(() => {
  const id = companionSessionId();
  if (!id) return tr("nav.newSession");
  const local = companionSessionSummary();
  if (local?.sessionName?.trim()) return local.sessionName.trim();
  const fleetRow = fleetSessionRow(companionSessionDevice(), id);
  if (fleetRow?.title?.trim()) return fleetRow.title.trim();
  return tr("nav.newSession");
});

export const companionHasEarlierTurns = computed<boolean>(() => companionTranscriptWindow.hasEarlier());

export function removeCompanionImageAttachment(id: string): void {
  companionImageAttachments.update(current => current.filter(item => item.id !== id));
}

export function addCompanionFileAttachment(item: FileAttachment): void {
  companionFileAttachments.update(current => {
    const exists = current.some(existing => existing.path === item.path);
    return exists ? current : [...current, item];
  });
}

export function removeCompanionFileAttachment(id: string): void {
  companionFileAttachments.update(current => current.filter(item => item.id !== id));
}

export function addCompanionSessionReference(reference: SessionReferenceCandidate): void {
  companionSessionReferences.update(current => mergeSessionReferences(current, [reference]));
}

export function removeCompanionSessionReference(key: string): void {
  companionSessionReferences.update(current => current.filter(reference => sessionReferenceKey(reference) !== key));
}

function matchesCompanionPending(pending: PendingTurnState, sessionId: string, key?: string): boolean {
  const targetKey = key ?? companionSessionKey() ?? sessionKey(sessionId, companionSessionDevice());
  if (pending.sessionKey) return pending.sessionKey === targetKey;
  return pending.sessionId === sessionId;
}

export function setCompanionPendingTurn(
  sessionId: string,
  userText: string,
  turnId?: string,
  images?: ImageAttachment[],
  referenceDraft?: SessionReferenceDraft,
  agentType?: string,
): void {
  const trimmed = userText.trim();
  if (
    !sessionId ||
    (!trimmed && !(images && images.length > 0) && !(referenceDraft && referenceDraft.references.length > 0))
  ) {
    return;
  }
  const key = companionSessionKey() ?? sessionKey(sessionId, companionSessionDevice());
  companionPendingTurnState.set({
    sessionId,
    ...(agentType ? { agentType } : {}),
    sessionKey: key,
    submissionId: turnId || createClientTurnId(),
    ...(turnId ? { turnId } : {}),
    userText: trimmed,
    ...(images && images.length > 0 ? { images: [...images] } : {}),
    ...(referenceDraft && referenceDraft.references.length > 0 ? { referenceDraft } : {}),
    createdAt: Date.now(),
  });
}

export function bindCompanionPendingTurnId(
  sessionId: string,
  turnId: string,
  userText?: string,
  images?: ImageAttachment[],
): void {
  const current = companionPendingTurnState();
  const key = companionSessionKey() ?? sessionKey(sessionId, companionSessionDevice());
  const trimmedIncoming = userText?.trim() ?? "";
  if (current && matchesCompanionPending(current, sessionId, key)) {
    const mergedImages =
      current.images && current.images.length > 0
        ? current.images
        : images && images.length > 0
          ? [...images]
          : undefined;
    const sameOrUnbound = !current.turnId || current.turnId === turnId;
    const nextUserText = sameOrUnbound
      ? current.userText || trimmedIncoming
      : trimmedIncoming || current.userText;
    companionPendingTurnState.set({
      ...current,
      sessionKey: current.sessionKey ?? key,
      turnId,
      userText: nextUserText,
      ...(mergedImages ? { images: mergedImages } : {}),
    });
    return;
  }
  if (trimmedIncoming || (images && images.length > 0)) {
    setCompanionPendingTurn(sessionId, trimmedIncoming, turnId, images);
  }
}

export function clearCompanionPendingTurn(sessionId?: string, key?: string, expectedTurnId?: string): void {
  const current = companionPendingTurnState();
  if (!current) return;
  if (sessionId && !matchesCompanionPending(current, sessionId, key)) return;
  if (expectedTurnId !== undefined) {
    if (!current.turnId || current.turnId !== expectedTurnId) return;
  }
  companionPendingTurnState.set(null);
}

function reconcileCompanionPendingWithPersisted(
  sessionId: string,
  turns: TranscriptTurnView[],
  key: string,
): void {
  const pending = companionPendingTurnState();
  if (!pending || !matchesCompanionPending(pending, sessionId, key) || !pending.turnId) return;
  const matched = turns.find(turn => turn.turnId === pending.turnId);
  if (matched && matched.settled !== false) {
    clearCompanionPendingTurn(sessionId, key, pending.turnId);
  }
}

function resetCompanionRuntimeState(): void {
  companionExternalHistory.clear();
  companionTranscriptWindow.reset();
  companionTurnError.set("");
  companionSendNotice.set("");
  companionPendingTurnState.set(null);
}

/**
 * Selects a real normal session into the independent MiniApp companion floating
 * chat without modifying the main window's active workspace or session.
 */
export function selectCompanionSession(
  sessionId: string,
  deviceId?: string,
  workspaceId?: string | null,
  options?: { freshlyCreated?: boolean; workspacePath?: string },
): void {
  const device = fleetActive() ? (deviceId ?? companionSessionDevice() ?? deviceContext()) : "";
  const nextKey = `${device}/${sessionId}`;
  const freshlyCreated = options?.freshlyCreated === true;
  const prevId = companionSessionId();
  const prevKey = companionSessionKey();
  const row = sessionSummaryOnDevice(sessionId, device);
  const fleetRow = fleetActive() ? fleetSessionRow(device, sessionId) : null;
  const resolvedWs =
    workspaceId ||
    row?.workspaceId ||
    fleetRow?.workspaceId ||
    companionWorkspaceId() ||
    null;

  batch(() => {
    companionMissingSessionNotice.set(false);
    if (options?.workspacePath) {
      companionResolvedWorkspacePath.set(options.workspacePath);
    }
    if (prevKey !== nextKey) {
      notifyCompanionSessionSwitch("leave", prevId, prevKey);
      resetCompanionRuntimeState();
      companionSessionDevice.set(device);
      companionWorkspaceId.set(resolvedWs);
      companionSessionId.set(sessionId);
      companionTurnsLoading.set(!freshlyCreated);
      notifyCompanionSessionSwitch("enter", sessionId, nextKey);
    } else if (resolvedWs && companionWorkspaceId() !== resolvedWs) {
      companionWorkspaceId.set(resolvedWs);
    }
  });

  if (freshlyCreated) return;
  // A MiniApp may bind a topic before it opens the floating window. Only
  // the visible conversation can acknowledge its receipt.
  const currentCursor = companionTranscriptWindow.getCursor();
  const sameSessionWithHistory =
    prevKey === nextKey &&
    Boolean(currentCursor && currentCursor.sessionKey === nextKey) &&
    untracked(companionTurns).length > 0;
  void loadCompanionTurns(sessionId, {
    silent: true,
    ...(resolvedWs ? { workspaceId: resolvedWs } : {}),
    ...(!sameSessionWithHistory ? { refreshExternalHistory: true } : {}),
  });
  void loadQuestionMailbox(sessionId, device);
}

/**
 * Resets the companion floating chat to a ready-to-send pending topic state
 * (`companionSessionId = null`) so blank topics never create junk empty
 * sessions and missing/deleted historical sessions never block the UI.
 */
export function resetCompanionToPendingTopic(
  deviceId?: string,
  workspaceId?: string | null,
  options?: { workspacePath?: string; missingSession?: boolean },
): void {
  const device = fleetActive() ? (deviceId ?? companionSessionDevice() ?? deviceContext()) : "";
  const prevId = companionSessionId();
  const prevKey = companionSessionKey();
  batch(() => {
    if (prevId) {
      notifyCompanionSessionSwitch("leave", prevId, prevKey);
    }
    resetCompanionRuntimeState();
    companionSessionDevice.set(device);
    if (workspaceId !== undefined) companionWorkspaceId.set(workspaceId);
    if (options?.workspacePath !== undefined) companionResolvedWorkspacePath.set(options.workspacePath);
    companionSessionId.set(null);
    companionMissingSessionNotice.set(Boolean(options?.missingSession));
  });
}

export function clearCompanionSession(options?: { markMissing?: boolean }): void {
  const prevId = companionSessionId();
  const prevKey = companionSessionKey();
  batch(() => {
    if (prevId) notifyCompanionSessionSwitch("close", prevId, prevKey);
    companionSessionId.set(null);
    resetCompanionRuntimeState();
    if (options?.markMissing) companionMissingSessionNotice.set(true);
  });
}

export async function loadCompanionTurns(
  sessionId: string,
  options?: { silent?: boolean; refreshExternalHistory?: boolean; workspaceId?: string; onCommit?: (loaded: TranscriptTurnView[]) => void },
): Promise<TranscriptTurnView[] | null> {
  return companionTranscriptWindow.loadTail(sessionId, options);
}

export async function loadCompanionEarlierTurns(options?: { force?: boolean }): Promise<void> {
  await companionTranscriptWindow.loadEarlier(options);
}

const companionTurnSlot: SessionTurnSlot = {
  pane: 2,
  getSessionId: companionSessionId,
  getSessionKey: companionSessionKey,
  getDeviceId: companionSessionDevice,
  getWorkspaceId: (sessionId, device) => {
    const explicit = companionWorkspaceId();
    if (explicit) return explicit;
    const row = sessionSummaryOnDevice(sessionId, device);
    return row?.workspaceId || (fleetActive() ? fleetSessionRow(device, sessionId)?.workspaceId : undefined);
  },
  getFallbackWorkspaceId: () => companionWorkspaceId() || activeWorkspaceId() || "",
  getWorkspaceRecord: companionWorkspaceRecord,
  captureDraft: () => companionComposerDraft.capture(),
  getExternalHistory: () => companionExternalHistory.history(),
  getTurnsLoading: companionTurnsLoading,
  getPendingTurn: companionPendingTurnState,
  setPendingTurn: setCompanionPendingTurn,
  bindPendingTurnId: bindCompanionPendingTurnId,
  clearPendingTurn: clearCompanionPendingTurn,
  getRunningTurnId: companionRunningTurnId,
  setTurnError: message => companionTurnError.set(message),
  setSendNotice: message => companionSendNotice.set(message),
  selectSession: (sessionId, deviceId, workspaceId) => selectCompanionSession(sessionId, deviceId, workspaceId),
  loadTurns: (sessionId, options) => loadCompanionTurns(sessionId, options),
  clearStreamedText: clearCompanionStreamedText,
  allowMiniAppIntercept: true,
  stopping: stoppingCompanionTurn,
};

/**
 * Submits a message from the MiniApp Companion Floating Chat.
 * When the active topic has no session yet (`companionSessionId() === null`),
 * lazily creates a real bound normal session on first message while preserving
 * the user's typed draft and attachments across the unbound -> bound transition.
 */
export async function sendCompanionTurn(
  text: string,
  sendDuringTurn?: "immediate" | "queue",
  options?: SendTurnOptions,
): Promise<SubmitUserMessageResult["outcome"] | null> {
  let effectiveOptions = options;
  let restoreUnboundDraft: (() => void) | null = null;

  if (!companionSessionId()) {
    const unboundTarget = companionComposerDraft.capture();
    const capturedDraft = unboundTarget.read();
    const outgoingImages = options?.attachments ?? capturedDraft.images;
    const outgoingFiles = options?.files ?? capturedDraft.files;
    const outgoingRefs = options?.references ?? capturedDraft.references;
    if (!text.trim() && outgoingImages.length === 0 && outgoingFiles.length === 0 && outgoingRefs.length === 0) {
      return null;
    }

    let created: CompanionCreatedSession | null = null;
    try {
      if (companionSessionCreator) {
        created = await companionSessionCreator(options?.displayText || text);
      } else {
        created = await createFreshCompanionSession(options?.displayText || text);
      }
    } catch (error) {
      companionTurnError.set(error instanceof Error ? error.message : String(error));
      return null;
    }
    if (!created?.sessionId) {
      companionTurnError.set(tr("spaces.chat.sessionCreateFailed"));
      return null;
    }

    // Clear the unbound draft and transfer attachments/references into the real
    // session turn so nothing is lost when `companionSessionKey` transitions.
    unboundTarget.update(() => ({ text: "", images: [], files: [], references: [] }));
    restoreUnboundDraft = () => {
      if (!companionSessionId()) {
        unboundTarget.update(() => capturedDraft);
      } else {
        companionComposerDraft.capture().update(current =>
          current.text || current.images.length || current.files.length || current.references.length
            ? current
            : capturedDraft,
        );
      }
    };

    selectCompanionSession(created.sessionId, created.deviceId, created.workspaceId, {
      freshlyCreated: true,
      workspacePath: created.workspacePath,
    });
    rememberWorkspaceSessionSummaries(created.deviceId, [{
      sessionId: created.sessionId,
      sessionName: created.sessionName || tr("nav.newSession"),
      agentType: chosenAgentType(),
      workspaceId: created.workspaceId,
      ...(created.deviceId ? { deviceId: created.deviceId } : {}),
      status: "active",
      persistedStatus: "active",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      lastUpdated: Date.now(),
      messageCount: 0,
    }]);
    refreshCreatedSessionRow(created.workspaceId, created.deviceId, created.sessionId);
    void refreshSessionsSilently();

    effectiveOptions = {
      ...options,
      ...(outgoingImages.length > 0 ? { attachments: outgoingImages } : {}),
      ...(outgoingFiles.length > 0 ? { files: outgoingFiles } : {}),
      ...(outgoingRefs.length > 0 ? { references: outgoingRefs } : {}),
    };
  }

  const outcome = await submitSessionTurn(companionTurnSlot, text, sendDuringTurn, effectiveOptions);
  if (outcome === null && restoreUnboundDraft) {
    restoreUnboundDraft();
  }
  return outcome;
}

export async function stopCompanionTurn(): Promise<void> {
  return stopSessionTurn(companionTurnSlot);
}

/** Explicitly creates a fresh visible normal session inside the companion's target workspace. */
export async function createFreshCompanionSession(
  displayText?: string,
): Promise<CompanionCreatedSession | null> {
  if (companionSessionCreator) {
    const created = await companionSessionCreator(displayText);
    if (created?.sessionId) {
      selectCompanionSession(created.sessionId, created.deviceId, created.workspaceId, {
        freshlyCreated: true,
        workspacePath: created.workspacePath,
      });
      refreshCreatedSessionRow(created.workspaceId, created.deviceId, created.sessionId);
      void refreshSessionsSilently();
      return created;
    }
  }
  const targetWs = companionWorkspaceId() || activeWorkspaceId();
  if (!targetWs) return null;
  const device = fleetActive() ? (companionSessionDevice() || deviceContext()) : "";
  const rootPath = companionWorkspaceRoot();
  let result: CompanionCreatedSession | null = null;
  await runStep(async () => {
    const created = await createSession(
      {
        sessionName: tr("nav.newSession"),
        agentType: chosenAgentType(),
        workspaceId: targetWs,
        ...(rootPath ? { workspacePath: rootPath } : {}),
      },
      device ? { target: device } : undefined,
    );
    if (!created?.sessionId) return;
    if (!created.reused) {
      const createdModel = (created.modelId ?? created.modelName ?? "").trim() || undefined;
      notifySessionCreated({ sessionId: created.sessionId, deviceId: device, workspaceId: targetWs, modelId: createdModel });
    }
    refreshCreatedSessionRow(targetWs, device, created.sessionId);
    rememberWorkspaceSessionSummaries(device, [{
      sessionId: created.sessionId,
      sessionName: created.sessionName || tr("nav.newSession"),
      agentType: created.agentType || chosenAgentType(),
      workspaceId: targetWs,
      ...(device ? { deviceId: device } : {}),
      status: "active",
      persistedStatus: "active",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      lastUpdated: Date.now(),
      messageCount: 0,
    }]);
    selectCompanionSession(created.sessionId, device, targetWs, {
      freshlyCreated: !created.reused,
      workspacePath: rootPath,
    });
    result = {
      sessionId: created.sessionId,
      deviceId: device,
      workspaceId: targetWs,
      workspacePath: rootPath,
      sessionName: created.sessionName,
    };
  });
  return result;
}

registerCompanionPaneBridge({
  selectSession: (id, device, wsId) => selectCompanionSession(id, device, wsId),
  loadTurns: (sessionId, options) => loadCompanionTurns(sessionId, options),
  clearIfMatches: predicate => {
    if (!companionSessionId()) return;
    if (predicate.deviceId !== undefined && companionSessionDevice() !== predicate.deviceId) return;
    if (predicate.sessionId && companionSessionId() === predicate.sessionId) {
      clearCompanionSession({ markMissing: true });
    } else if (predicate.workspaceId && companionWorkspaceId() === predicate.workspaceId) {
      clearCompanionSession({ markMissing: true });
    }
  },
  getTurns: () => companionTurns(),
  getPendingTurn: () => companionPendingTurnState(),
  setPendingTurn: setCompanionPendingTurn,
  bindPendingTurnId: bindCompanionPendingTurnId,
  clearPendingTurn: clearCompanionPendingTurn,
  setTurnError: message => companionTurnError.set(message),
});
