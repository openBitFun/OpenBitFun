// Unified 2.0 MiniApp ↔ normal-session collaboration bridge, compact mode
// state, and independent MiniApp Companion Floating Chat orchestration.
//
// Key architectural invariants:
// 1. Two distinct floating windows:
//    - Compact mode (`compactChatOpen`): shrinks the main window into a narrow
//      floating window and hides the main window.
//    - MiniApp Companion Chat (`companionChatOpen`): independent floating
//      session bound to a standalone SpacePage or native MiniAppWindow. NEVER
//      hides the main window, NEVER blanks the main SessionsScene, and NEVER
//      mutates the main window's `activeWorkspaceId` / `activeSessionId`.
// 2. Sidebar docking (`auxPane`, hostMode === "sidebar"):
//    - Attaches to the `auxOwnerPane()` (Pane 0 or Pane 1) without forcing the
//      user out of their current session.
//    - Explicitly detects remote SSH/Docker workspaces or cross-device
//      mismatches and degrades loudly with a one-click jump to local companion
//      chat instead of silently handing local host paths to a remote agent.
// 3. Short-handshake submission + backend-first turns:
//    - Intercepting composer input waits ONLY for the MiniApp to accept/submit
//      the turn (`claimHandoff`), never for the full 1-5 minute
//      generation run. Zero 15-second timeout double-send.
//    - Turn submission, cancellation, turn-text fallback, and turn-scoped
//      `agent:event` routing run directly on the Space's Rust backend over
//      `miniapp_inline`.

import { computed, signal, untracked } from "nsh";
import { backendConnection, fleetActive } from "./bridge";
import { tr } from "./i18n";
import {
  companionComposerText,
  companionMissingSessionNotice,
  companionSessionTitle,
  registerCompanionSessionCreator,
  resetCompanionToPendingTopic,
  selectCompanionSession,
  setCompanionPendingTurn,
  type CompanionCreatedSession,
} from "./companionSessionStore";
import { isRemoteWorkspace } from "./shared/workspaceUtils";
import {
  secondaryComposerText,
  secondarySessionSummary,
  secondaryWorkspaceRecord,
  setSecondaryPendingTurn,
} from "./splitSessionStore";
import {
  activeScene,
  activeSessionDevice,
  activeSessionId,
  activeSessionKey,
  activeWorkspace,
  activeWorkspaceId,
  auxOwnerPane,
  auxPaneOpen,
  auxPaneTab,
  companionChatOpen,
  companionSessionDevice,
  companionSessionId,
  companionSessionKey,
  companionWorkspaceId,
  composerText,
  deviceContext,
  navigateScene,
  refreshCreatedSessionRow,
  refreshSessionsSilently,
  registerMiniAppSendInterceptor,
  rememberWorkspaceSessionSummaries,
  requestComposerFocus,
  secondarySessionDevice,
  secondarySessionId,
  secondarySessionKey,
  secondaryWorkspaceId,
  selectSession,
  sessionKey,
  setPendingTurn,
  splitPaneOpen,
  type MiniAppSendInterceptorInput,
} from "./state";
import type {
  SpaceChatBindResolution,
  SpaceChatHostMode,
  SpaceChatSubmitTarget,
  SpaceFrameSession,
  SpaceWindowChatHooks,
} from "./spaceFrame";

export type CompactChatMode = "compact" | "miniapp";

export interface MiniAppChatSuggestion {
  label: string;
  prompt: string;
}

export interface ActiveMiniAppChatClaim {
  id: string;
  appId: string;
  appName: string;
  deviceId: string;
  hostMode: () => SpaceChatHostMode;
  scopeId: string;
  workspaceSubdir: string;
  boundSessionId: string | null;
  boundWorkspaceId: string | null;
  boundWorkspacePath: string;
  sessionStatus: "unbound" | "found" | "missing";
  title: string;
  placeholder: string;
  welcomeTitle: string;
  welcomeSubtitle: string;
  suggestions: MiniAppChatSuggestion[];
  dispatchUserMessage: (payload: Record<string, unknown>) => void;
  notifySessionBound: (payload: Record<string, unknown>) => void;
  createBoundSession: (displayText?: string) => Promise<CompanionCreatedSession | null>;
}

export interface CompactChatHostController {
  open(mode: CompactChatMode): void;
  close(restoreMain?: boolean): void;
  focus(): void;
  setPinned(pinned: boolean): void;
}

export interface CompanionChatHostController {
  open(): void;
  close(): void;
  focus(): void;
  setPinned(pinned: boolean): void;
}

export type SidebarMiniAppLinkState =
  | { kind: "linked"; claim: ActiveMiniAppChatClaim }
  | { kind: "detached"; claim: ActiveMiniAppChatClaim }
  | { kind: "incompatible"; claim: ActiveMiniAppChatClaim; reason: "remote_workspace" | "other_device" };

// ── Floating window hosts (Compact mode vs MiniApp Companion Chat) ───────────

export const compactChatOpen = signal(false);
export const compactChatMode = signal<CompactChatMode | null>(null);
export const compactChatPinned = signal(true);
const compactChatHost = signal<CompactChatHostController | null>(null);
export const compactChatNativeAvailable = computed(() => compactChatHost() !== null);

export { companionChatOpen };
export const companionChatPinned = signal(true);
const companionChatHost = signal<CompanionChatHostController | null>(null);
export const companionChatNativeAvailable = computed(() => companionChatHost() !== null);

// ── Multi-claim registry (prevents SpacePage, auxPane, and native windows colliding) ──

const claimsById = signal<Record<string, ActiveMiniAppChatClaim>>({});
const companionClaimOrder = signal<string[]>([]);
const detachedBindings = signal<Record<string, boolean>>({});
let claimCounter = 0;

/** Active MiniApp claim mounted inside `auxPane` (right sidebar beside normal session). */
export const activeSidebarMiniAppClaim = computed<ActiveMiniAppChatClaim | null>(() => {
  if (!auxPaneOpen() || auxPaneTab() !== "space") return null;
  for (const claim of Object.values(claimsById())) {
    if (claim.hostMode() === "sidebar") return claim;
  }
  return null;
});

/** Active standalone / native-window MiniApp claim driving the companion floating chat. */
export const activeCompanionMiniAppClaim = computed<ActiveMiniAppChatClaim | null>(() => {
  const all = claimsById();
  const order = companionClaimOrder();
  for (let i = order.length - 1; i >= 0; i -= 1) {
    const claim = all[order[i]!];
    if (claim && claim.hostMode() !== "sidebar") return claim;
  }
  for (const claim of Object.values(all)) {
    if (claim.hostMode() !== "sidebar") return claim;
  }
  return null;
});

/** Backwards-compatible accessor returning whichever MiniApp chat claim is active. */
export const activeMiniAppChat = computed<ActiveMiniAppChatClaim | null>(
  () => activeSidebarMiniAppClaim() ?? activeCompanionMiniAppClaim(),
);

function detachKey(claimId: string, sessionKeyValue: string | null): string {
  return `${claimId}::${sessionKeyValue || "pending"}`;
}

export function isMiniAppChatDetached(claimId?: string | null, sessionKeyValue?: string | null): boolean {
  const resolvedClaimId = claimId ?? activeMiniAppChat()?.id ?? null;
  if (!resolvedClaimId) return false;
  return Boolean(detachedBindings()[detachKey(resolvedClaimId, sessionKeyValue ?? null)]);
}

/** Backwards-compatible boolean signal-like accessor for the active claim's detach state. */
export const miniAppChatDetached = computed<boolean>(() => {
  const sidebar = activeSidebarMiniAppClaim();
  if (sidebar) {
    const key = splitPaneOpen() && auxOwnerPane() === 1 ? secondarySessionKey() : activeSessionKey();
    return isMiniAppChatDetached(sidebar.id, key);
  }
  const companion = activeCompanionMiniAppClaim();
  if (companion) {
    return isMiniAppChatDetached(companion.id, companionSessionKey());
  }
  return false;
});

export function detachMiniAppChat(claimId?: string, sessionKeyValue?: string | null): void {
  const targetId = claimId ?? activeMiniAppChat()?.id;
  if (!targetId) return;
  const resolvedKey =
    sessionKeyValue !== undefined
      ? sessionKeyValue
      : targetId === activeSidebarMiniAppClaim()?.id
        ? (splitPaneOpen() && auxOwnerPane() === 1 ? secondarySessionKey() : activeSessionKey())
        : companionSessionKey();
  detachedBindings.update(prev => ({ ...prev, [detachKey(targetId, resolvedKey)]: true }));
}

export function reattachMiniAppChat(claimId?: string, sessionKeyValue?: string | null): void {
  const targetId = claimId ?? activeMiniAppChat()?.id;
  if (!targetId) return;
  const resolvedKey =
    sessionKeyValue !== undefined
      ? sessionKeyValue
      : targetId === activeSidebarMiniAppClaim()?.id
        ? (splitPaneOpen() && auxOwnerPane() === 1 ? secondarySessionKey() : activeSessionKey())
        : companionSessionKey();
  detachedBindings.update(prev => {
    const key = detachKey(targetId, resolvedKey);
    if (!(key in prev)) return prev;
    const next = { ...prev };
    delete next[key];
    return next;
  });
}

/**
 * Resolves whether a sidebar-docked MiniApp applies to `pane` (0 or 1), and
 * checks same-device & local-workspace compatibility so local MiniApp paths
 * are never silently forwarded to a remote SSH/Docker workspace agent.
 */
export function sidebarMiniAppLinkState(pane: 0 | 1): SidebarMiniAppLinkState | null {
  const claim = activeSidebarMiniAppClaim();
  if (!claim) return null;
  const targetPane: 0 | 1 = splitPaneOpen() ? auxOwnerPane() : 0;
  if (pane !== targetPane) return null;
  const sessionId = pane === 1 ? secondarySessionId() : activeSessionId();
  if (!sessionId) return null;
  const paneDevice = pane === 1 ? secondarySessionDevice() : activeSessionDevice();
  const paneWorkspace = pane === 1 ? secondaryWorkspaceRecord() : activeWorkspace();
  if (fleetActive() && claim.deviceId && paneDevice && paneDevice !== claim.deviceId) {
    return { kind: "incompatible", claim, reason: "other_device" };
  }
  if (isRemoteWorkspace(paneWorkspace)) {
    return { kind: "incompatible", claim, reason: "remote_workspace" };
  }
  const key = pane === 1 ? secondarySessionKey() : activeSessionKey();
  if (isMiniAppChatDetached(claim.id, key)) {
    return { kind: "detached", claim };
  }
  return { kind: "linked", claim };
}

// ── Host controller registration & window actions ────────────────────────────

export function installCompactChatHost(controller: CompactChatHostController | null): void {
  compactChatHost.set(controller);
}

export function installCompanionChatHost(controller: CompanionChatHostController | null): void {
  companionChatHost.set(controller);
}

export function setCompactChatPinned(pinned: boolean): void {
  compactChatPinned.set(pinned);
  compactChatHost()?.setPinned(pinned);
}

export function setCompanionChatPinned(pinned: boolean): void {
  companionChatPinned.set(pinned);
  companionChatHost()?.setPinned(pinned);
}

/** Opens the floating MiniApp Companion Chat window without touching main panes. */
export function openMiniAppCompanionChat(options?: {
  draft?: string;
  claimId?: string;
}): { mode: "miniapp"; sessionId: string | null } {
  const targetClaim = options?.claimId ? claimsById()[options.claimId] ?? activeCompanionMiniAppClaim() : activeCompanionMiniAppClaim();
  if (targetClaim) {
    companionClaimOrder.update(list => [...list.filter(id => id !== targetClaim.id), targetClaim.id]);
    reattachMiniAppChat(targetClaim.id, companionSessionKey());
    const alreadySynced =
      targetClaim.sessionStatus === "found"
        ? Boolean(targetClaim.boundSessionId && companionSessionId() === targetClaim.boundSessionId)
        : companionSessionId() === null && companionMissingSessionNotice() === (targetClaim.sessionStatus === "missing");
    if (!alreadySynced) {
      syncCompanionStateFromClaim(targetClaim);
    }
  }
  if (typeof options?.draft === "string" && options.draft.trim()) {
    companionComposerText.set(options.draft);
  }
  companionChatOpen.set(true);
  companionChatHost()?.open();
  requestComposerFocus();
  return { mode: "miniapp", sessionId: companionSessionId() };
}

export function toggleMiniAppCompanionChat(options?: {
  draft?: string;
  claimId?: string;
}): { open: boolean; mode: "miniapp"; sessionId: string | null } {
  if (companionChatOpen() && !options?.draft?.trim()) {
    closeMiniAppCompanionChat();
    return { open: false, mode: "miniapp", sessionId: companionSessionId() };
  }
  const res = openMiniAppCompanionChat(options);
  return { open: true, mode: res.mode, sessionId: res.sessionId };
}

export function closeMiniAppCompanionChat(): void {
  companionChatOpen.set(false);
  companionChatHost()?.close();
}

/** Opens Account-menu Compact Mode (hides main window) or routes `"miniapp"` to companion chat. */
export async function openCompactChat(
  mode: CompactChatMode,
  options?: {
    draft?: string;
    deviceId?: string;
    focusOnly?: boolean;
    preferPrimaryAssistant?: boolean;
    claimId?: string;
  },
): Promise<{ mode: CompactChatMode | "sidebar"; sessionId: string | null }> {
  if (options?.focusOnly) {
    if (typeof options.draft === "string" && options.draft.trim()) {
      const targetPane: 0 | 1 = splitPaneOpen() ? auxOwnerPane() : 0;
      if (targetPane === 1) secondaryComposerText.set(options.draft);
      else composerText.set(options.draft);
    }
    if (activeScene() !== "sessions") navigateScene("sessions");
    requestComposerFocus();
    const targetSession = splitPaneOpen() && auxOwnerPane() === 1 ? secondarySessionId() : activeSessionId();
    return { mode: "sidebar", sessionId: targetSession };
  }
  if (mode === "miniapp") {
    return openMiniAppCompanionChat({ draft: options?.draft, claimId: options?.claimId });
  }
  if (typeof options?.draft === "string" && options.draft.trim()) {
    composerText.set(options.draft);
  }
  compactChatMode.set("compact");
  compactChatOpen.set(true);
  compactChatHost()?.open("compact");
  requestComposerFocus();
  return { mode: "compact", sessionId: activeSessionId() };
}

export async function toggleCompactChat(
  mode: CompactChatMode,
  options?: { draft?: string; deviceId?: string; focusOnly?: boolean; claimId?: string },
): Promise<{ open: boolean; mode: CompactChatMode | "sidebar"; sessionId: string | null }> {
  if (options?.focusOnly) {
    const res = await openCompactChat(mode, options);
    return { open: true, mode: res.mode, sessionId: res.sessionId };
  }
  if (mode === "miniapp") {
    return toggleMiniAppCompanionChat({ draft: options?.draft, claimId: options?.claimId });
  }
  if (compactChatOpen()) {
    closeCompactChat();
    return { open: false, mode: "compact", sessionId: activeSessionId() };
  }
  const res = await openCompactChat("compact", options);
  return { open: true, mode: res.mode, sessionId: res.sessionId };
}

export function closeCompactChat(options?: { restoreMain?: boolean }): void {
  const prevMode = compactChatMode();
  const shouldRestore = options?.restoreMain ?? prevMode === "compact";
  compactChatOpen.set(false);
  compactChatMode.set(null);
  compactChatHost()?.close(shouldRestore);
}

/** Restores the full main window to the Sessions view and closes Compact Mode. */
export function expandCompactChatToMainWindow(): void {
  compactChatOpen.set(false);
  compactChatMode.set(null);
  navigateScene("sessions");
  compactChatHost()?.close(true);
}

/**
 * Promotes the active companion session into the main window's Sessions view
 * and closes the floating companion window.
 */
export function openCompanionSessionInMainWindow(): void {
  const sid = companionSessionId();
  const dev = companionSessionDevice();
  const wsId = companionWorkspaceId();
  closeMiniAppCompanionChat();
  if (sid) {
    selectSession(sid, dev || undefined, wsId || undefined);
  }
  navigateScene("sessions");
}

function syncCompanionStateFromClaim(claim: ActiveMiniAppChatClaim): void {
  const device = fleetActive() ? (claim.deviceId || deviceContext()) : "";
  if (claim.sessionStatus === "found" && claim.boundSessionId) {
    selectCompanionSession(claim.boundSessionId, device, claim.boundWorkspaceId, {
      workspacePath: claim.boundWorkspacePath || undefined,
    });
  } else {
    resetCompanionToPendingTopic(device, claim.boundWorkspaceId, {
      workspacePath: claim.boundWorkspacePath,
      missingSession: claim.sessionStatus === "missing",
    });
  }
}

// Wire lazy session creation for `companionSessionStore` onto the active companion claim.
registerCompanionSessionCreator(async displayText => {
  const claim = activeCompanionMiniAppClaim();
  if (!claim) return null;
  const connection = backendConnection();
  const previousKey = companionSessionKey();
  const detached = !previousKey && isMiniAppChatDetached(claim.id, null);
  const created = await claim.createBoundSession(detached ? undefined : displayText);
  if (!created?.sessionId) return null;
  const current = activeCompanionMiniAppClaim();
  if (backendConnection() !== connection || current?.id !== claim.id || current.scopeId !== claim.scopeId
    || current.deviceId !== claim.deviceId || companionSessionKey() !== previousKey) return null;
  // The first send creates the real session before interception. Keep the
  // user's detach choice on that session, without applying it to the next topic.
  if (!previousKey && (detached || isMiniAppChatDetached(claim.id, null))) {
    detachMiniAppChat(claim.id, sessionKey(created.sessionId, created.deviceId));
    reattachMiniAppChat(claim.id, null);
  }
  claimsById.update(prev => {
    const existing = prev[claim.id];
    if (!existing) return prev;
    return {
      ...prev,
      [claim.id]: {
        ...existing,
        boundSessionId: created.sessionId,
        boundWorkspaceId: created.workspaceId,
        boundWorkspacePath: created.workspacePath ?? existing.boundWorkspacePath,
        sessionStatus: "found",
      },
    };
  });
  claim.notifySessionBound({
    scopeId: claim.scopeId || undefined,
    sessionId: created.sessionId,
    workspaceId: created.workspaceId,
    workspacePath: created.workspacePath,
    created: true,
  });
  return created;
});

// ── Short-handshake submit interceptor (decoupled from long-running turns) ───

interface HandoffResult {
  accepted?: boolean;
  passThrough?: boolean;
  error?: string;
  timedOut?: boolean;
}

interface HandoffTarget {
  connection: ReturnType<typeof backendConnection>;
  deviceId: string;
  sessionId: string;
  workspaceId?: string;
  companion: boolean;
}

interface PendingHandoff {
  requestId: string;
  claimId: string;
  target: HandoffTarget;
  resolve: (outcome: HandoffResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

const HANDOFF_TIMEOUT_MS = 8_000;
// Match the SDK's bounded chat request history. A handler can run several
// turns before chat.completeUserMessage, or disappear without completing.
const MAX_ACTIVE_HANDOFFS = 128;
const pendingHandoffs = new Map<string, PendingHandoff>();

function takeHandoff(requestId: string) {
  const entry = pendingHandoffs.get(requestId);
  if (!entry) return;
  clearTimeout(entry.timer);
  pendingHandoffs.delete(requestId);
  return entry.resolve;
}

function settleHandoff(requestId: string, outcome: HandoffResult): void {
  takeHandoff(requestId)?.(outcome);
}

async function interceptNormalSessionSend(input: MiniAppSendInterceptorInput): Promise<boolean> {
  let claim: ActiveMiniAppChatClaim | null = null;
  if (input.pane === 2) {
    const companion = activeCompanionMiniAppClaim();
    if (companion && !isMiniAppChatDetached(companion.id, companionSessionKey())) {
      claim = companion;
    }
  } else {
    const link = sidebarMiniAppLinkState(input.pane);
    if (link?.kind === "linked") {
      claim = link.claim;
    }
  }
  if (!claim) return false;

  const requestId = `miniapp-chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const paneWorkspace = input.pane === 2 ? companionWorkspaceId()
    : input.pane === 1 ? secondaryWorkspaceId()
    : input.deviceId === deviceContext() ? activeWorkspaceId() : null;
  const workspaceId = input.workspaceId || paneWorkspace || undefined;
  const handoffResult = await new Promise<HandoffResult>(resolve => {
    const timer = setTimeout(() => {
      settleHandoff(requestId, { timedOut: true });
    }, HANDOFF_TIMEOUT_MS);
    pendingHandoffs.set(requestId, {
      requestId,
      claimId: claim!.id,
      target: {
        connection: backendConnection(), deviceId: input.deviceId, sessionId: input.sessionId,
        workspaceId, companion: input.pane === 2,
      },
      resolve,
      timer,
    });
    claim!.dispatchUserMessage({
      requestId,
      text: input.text,
      displayText: input.displayText,
      sessionId: input.sessionId,
      workspaceId,
      workspacePath: input.workspacePath,
      imageContexts: input.imageContexts,
      source: "nsh-normal-session",
    });
  });

  if (handoffResult.accepted) return true;
  if (handoffResult.passThrough || handoffResult.timedOut) return false;
  if (handoffResult.error) {
    if (handoffResult.error.includes("no chat:userMessage handler")) return false;
    throw new Error(handoffResult.error);
  }
  return false;
}

registerMiniAppSendInterceptor(interceptNormalSessionSend);

// ── Claim normalization & hooks factory ──────────────────────────────────────

function readSuggestions(raw: unknown): MiniAppChatSuggestion[] {
  if (!Array.isArray(raw)) return [];
  const out: MiniAppChatSuggestion[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      const value = item.trim();
      out.push({ label: value, prompt: value });
    } else if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      const label = typeof rec.label === "string" ? rec.label.trim() : "";
      const prompt = typeof rec.prompt === "string" ? rec.prompt.trim() : label;
      if (label || prompt) out.push({ label: label || prompt, prompt: prompt || label });
    }
    if (out.length >= 6) break;
  }
  return out;
}

function readOptionalString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Creates `SpaceWindowChatHooks` binding a MiniApp frame (`SpacePage`,
 * `auxPane`, or standalone native desktop window) to the 2.0 backend-first
 * normal-session protocol and independent companion floating chat window.
 */
export function createNormalSessionChatHooks(config: {
  appId: string;
  appName: () => string;
  deviceId: () => string;
  hostMode: () => SpaceChatHostMode;
  getSession: () => SpaceFrameSession | null;
}): SpaceWindowChatHooks {
  const claimId = `claim-${++claimCounter}-${config.appId}`;
  const activeRequests = new Map<string, HandoffTarget>();
  const currentDevice = () => fleetActive() ? (config.deviceId() || deviceContext()) : "";
  const sameRuntime = (target: HandoffTarget) =>
    target.connection === backendConnection() && target.deviceId === currentDevice();

  // Claim before starting the RPC. Once the composer has fallen back to an
  // ordinary send, a late explicit request must never take over another send.
  const claimHandoff = (requestId: string | null, sessionId?: string, workspaceId?: string) => {
    let match: PendingHandoff | undefined;
    if (requestId !== null) {
      match = pendingHandoffs.get(requestId);
      if (!activeRequests.has(requestId) && match?.claimId !== claimId) {
        throw new Error("MiniApp chat request is no longer active.");
      }
    } else {
      // Older SDKs omitted the id. A direct invocation has no matching send.
      const ambiguous = "Concurrent MiniApp messages require an explicit chatRequestId.";
      for (const pending of pendingHandoffs.values()) {
        if (pending.claimId !== claimId || (sessionId && pending.target.sessionId !== sessionId)) continue;
        if (match) throw new Error(ambiguous);
        match = pending;
      }
      if (!match) return;
      for (const active of activeRequests.values()) {
        if (!sessionId || active.sessionId === sessionId) throw new Error(ambiguous);
      }
      requestId = match.requestId;
    }
    const target = match?.target ?? activeRequests.get(requestId)!;
    const originalSession = !sessionId || sessionId === target.sessionId;
    if (!sameRuntime(target) || (originalSession && workspaceId && target.workspaceId && workspaceId !== target.workspaceId)) {
      const error = "MiniApp chat target changed before submission.";
      if (match) settleHandoff(requestId, { error });
      throw new Error(error);
    }
    if (!match) return { requestId };
    const resolve = takeHandoff(requestId)!;
    if (activeRequests.size >= MAX_ACTIVE_HANDOFFS) activeRequests.delete(activeRequests.keys().next().value!);
    activeRequests.set(requestId, target);
    return { requestId, finish: (error?: string) => resolve(error ? { error } : { accepted: true }) };
  };

  const upsertClaim = (
    params: Record<string, unknown>,
    resolved?: SpaceChatBindResolution | null,
    syncCompanion = false,
  ) => {
    const existing = untracked(claimsById)[claimId];
    const composer = params.composer && typeof params.composer === "object"
      ? (params.composer as Record<string, unknown>)
      : {};
    const welcome = params.welcome && typeof params.welcome === "object"
      ? (params.welcome as Record<string, unknown>)
      : {};
    const nextTitle = readOptionalString(params.title) || existing?.title || config.appName();
    const nextPlaceholder = readOptionalString(composer.placeholder) || existing?.placeholder || "";
    const nextWelcomeTitle = readOptionalString(welcome.title) || existing?.welcomeTitle || "";
    const nextWelcomeSubtitle =
      readOptionalString(welcome.description ?? welcome.subtitle) || existing?.welcomeSubtitle || "";
    const parsedSuggestions = readSuggestions(welcome.suggestions ?? welcome.prompts);
    const nextSuggestions = parsedSuggestions.length > 0 ? parsedSuggestions : (existing?.suggestions ?? []);
    const nextScopeId =
      "scopeId" in params ? readOptionalString(params.scopeId) : (existing?.scopeId ?? "");
    if (existing && existing.scopeId !== nextScopeId) reattachMiniAppChat(claimId, null);
    const nextSubdir =
      "workspaceSubdir" in params ? readOptionalString(params.workspaceSubdir) : (existing?.workspaceSubdir ?? "");
    const nextSessionId =
      resolved !== undefined
        ? (resolved?.sessionId ?? null)
        : (existing?.boundSessionId ?? null);
    const nextWorkspaceId =
      resolved !== undefined
        ? (resolved?.workspaceId ?? existing?.boundWorkspaceId ?? null)
        : (existing?.boundWorkspaceId ?? null);
    const nextWorkspacePath =
      resolved !== undefined
        ? (resolved?.workspacePath ?? existing?.boundWorkspacePath ?? "")
        : (existing?.boundWorkspacePath ?? "");
    const nextStatus: "unbound" | "found" | "missing" =
      resolved !== undefined
        ? (resolved?.status ?? "unbound")
        : (existing?.sessionStatus ?? "unbound");

    const claim: ActiveMiniAppChatClaim = {
      id: claimId,
      appId: config.appId,
      appName: config.appName(),
      deviceId: config.deviceId(),
      hostMode: config.hostMode,
      scopeId: nextScopeId,
      workspaceSubdir: nextSubdir,
      boundSessionId: nextSessionId,
      boundWorkspaceId: nextWorkspaceId,
      boundWorkspacePath: nextWorkspacePath,
      sessionStatus: nextStatus,
      title: nextTitle,
      placeholder: nextPlaceholder,
      welcomeTitle: nextWelcomeTitle,
      welcomeSubtitle: nextWelcomeSubtitle,
      suggestions: nextSuggestions,
      dispatchUserMessage: payload => config.getSession()?.sendEvent("chat:userMessage", payload),
      notifySessionBound: payload => config.getSession()?.sendEvent("chat:sessionBound", payload),
      createBoundSession: async displayText => {
        const frame = config.getSession();
        if (!frame) return null;
        const latest = untracked(claimsById)[claimId];
        const raw = (await frame.createBoundChatSession({
          ...(latest?.scopeId ? { scopeId: latest.scopeId } : {}),
          title: latest?.title || config.appName(),
          ...(latest?.workspaceSubdir ? { workspaceSubdir: latest.workspaceSubdir } : {}),
          ...(displayText ? { displayText } : {}),
        })) as Record<string, unknown> | null;
        const sessionId = readOptionalString(raw?.sessionId);
        const workspaceId = readOptionalString(raw?.workspaceId);
        if (!sessionId || !workspaceId) return null;
        return {
          sessionId,
          deviceId: fleetActive() ? (config.deviceId() || deviceContext()) : "",
          workspaceId,
          workspacePath: readOptionalString(raw?.workspacePath),
          sessionName: readOptionalString(raw?.sessionName),
        };
      },
    };

    claimsById.update(prev => ({ ...prev, [claimId]: claim }));
    if (config.hostMode() !== "sidebar") {
      companionClaimOrder.update(list => [...list.filter(id => id !== claimId), claimId]);
      if (syncCompanion) {
        syncCompanionStateFromClaim(claim);
      }
    }
  };

  const releaseClaim = () => {
    activeRequests.clear();
    detachedBindings.update(previous => {
      const keys = Object.keys(previous).filter(key => key.startsWith(claimId + "::"));
      if (!keys.length) return previous;
      const next = { ...previous };
      for (const key of keys) delete next[key];
      return next;
    });
    const wasActiveCompanion = activeCompanionMiniAppClaim()?.id === claimId;
    claimsById.update(prev => {
      if (!(claimId in prev)) return prev;
      const next = { ...prev };
      delete next[claimId];
      return next;
    });
    companionClaimOrder.update(list => list.filter(id => id !== claimId));
    for (const [reqId, pending] of [...pendingHandoffs.entries()]) {
      if (pending.claimId === claimId) {
        settleHandoff(reqId, { passThrough: true });
      }
    }
    if (wasActiveCompanion && companionChatOpen() && !activeCompanionMiniAppClaim()) {
      closeMiniAppCompanionChat();
    }
  };

  const resolveSubmitTarget = (params: Record<string, unknown>): SpaceChatSubmitTarget => {
    const current = untracked(claimsById)[claimId];
    const mode = config.hostMode();
    const explicitSessionId = readOptionalString(params.sessionId);
    const explicitWorkspaceId = readOptionalString(params.workspaceId);
    const scopeId = readOptionalString(params.scopeId) || current?.scopeId || undefined;
    const title = readOptionalString(params.title) || current?.title || config.appName();
    const workspaceSubdir = readOptionalString(params.workspaceSubdir) || current?.workspaceSubdir || undefined;

    // A handler can reply after navigation. Never borrow the new pane's
    // workspace, including when two devices use the same session id.
    const target = activeRequests.get(readOptionalString(params.chatRequestId));
    if (target) {
      const sessionId = explicitSessionId && explicitSessionId !== "normal-session" ? explicitSessionId : target.sessionId;
      return {
        sessionId,
        workspaceId: explicitWorkspaceId || (sessionId === target.sessionId ? target.workspaceId : undefined),
        scopeId, title, workspaceSubdir, createIfMissing: target.companion,
      };
    }

    if (mode === "sidebar") {
      const targetPane: 0 | 1 = splitPaneOpen() ? auxOwnerPane() : 0;
      const paneSessionId = targetPane === 1 ? secondarySessionId() : activeSessionId();
      const paneWorkspaceId =
        (targetPane === 1
          ? secondarySessionSummary()?.workspaceId || secondaryWorkspaceId()
          : activeWorkspaceId()) || undefined;
      return {
        sessionId: explicitSessionId || paneSessionId || undefined,
        workspaceId: explicitWorkspaceId || paneWorkspaceId,
        scopeId,
        title,
        workspaceSubdir,
        createIfMissing: false,
      };
    }

    const sessionId =
      (explicitSessionId && explicitSessionId !== "normal-session" ? explicitSessionId : "") ||
      companionSessionId() ||
      current?.boundSessionId ||
      undefined;
    const workspaceId = explicitWorkspaceId || companionWorkspaceId() || current?.boundWorkspaceId || undefined;
    return {
      sessionId,
      workspaceId,
      scopeId,
      title,
      workspaceSubdir,
      createIfMissing: true,
    };
  };

  const onTurnSubmitted = (result: Record<string, unknown>, params: Record<string, unknown>) => {
    const sessionId = readOptionalString(result.sessionId);
    const workspaceId = readOptionalString(result.workspaceId);
    const workspacePath = readOptionalString(result.workspacePath);
    const turnId = readOptionalString(result.turnId);
    const createdSession = result.createdSession === true;
    const displayText =
      readOptionalString(params.displayText ?? params.userText) ||
      readOptionalString(params.prompt ?? params.text);
    const device = currentDevice();
    const requestId = readOptionalString(params.chatRequestId);
    if (requestId) {
      const target = activeRequests.get(requestId);
      if (!target || !sameRuntime(target) || target.companion !== (config.hostMode() !== "sidebar")) return;
      if (target.companion && (companionSessionId() !== target.sessionId || companionSessionDevice() !== device)) return;
    }
    if (!sessionId) return;

    if (config.hostMode() !== "sidebar") {
      claimsById.update(prev => {
        const existing = prev[claimId];
        if (!existing) return prev;
        return {
          ...prev,
          [claimId]: {
            ...existing,
            boundSessionId: sessionId,
            boundWorkspaceId: workspaceId || existing.boundWorkspaceId,
            boundWorkspacePath: workspacePath || existing.boundWorkspacePath,
            sessionStatus: "found",
          },
        };
      });
      if (createdSession || companionSessionId() !== sessionId) {
        if (createdSession && workspaceId) {
          rememberWorkspaceSessionSummaries(device, [{
            sessionId,
            sessionName: displayText.slice(0, 48) || config.appName(),
            workspaceId,
            ...(device ? { deviceId: device } : {}),
            status: "active",
            persistedStatus: "active",
            createdAt: Date.now(),
            lastActiveAt: Date.now(),
            lastUpdated: Date.now(),
            messageCount: 0,
          }]);
          refreshCreatedSessionRow(workspaceId, device, sessionId);
          void refreshSessionsSilently();
        }
        selectCompanionSession(sessionId, device, workspaceId || undefined, {
          freshlyCreated: createdSession,
          workspacePath: workspacePath || undefined,
        });
        if (createdSession) {
          const latest = untracked(claimsById)[claimId];
          latest?.notifySessionBound({
            scopeId: readOptionalString(params.scopeId) || latest.scopeId || undefined,
            sessionId,
            workspaceId: workspaceId || latest.boundWorkspaceId || undefined,
            workspacePath: workspacePath || latest.boundWorkspacePath || undefined,
            created: true,
          });
        }
      }
      if (!companionChatOpen()) {
        openMiniAppCompanionChat({ claimId });
      }
      if (displayText) {
        setCompanionPendingTurn(sessionId, displayText, turnId || undefined);
      }
      return;
    }

    // Sidebar mode: ensure optimistic pending bubble on the linked pane when the
    // MiniApp initiates or retries a turn directly.
    if (displayText) {
      if (activeSessionId() === sessionId && activeSessionDevice() === device) {
        setPendingTurn(sessionId, displayText, turnId || undefined);
      } else if (splitPaneOpen() && secondarySessionId() === sessionId && secondarySessionDevice() === device) {
        setSecondaryPendingTurn(sessionId, displayText, turnId || undefined);
      }
    }
  };

  return {
    bind: (params, resolved) => {
      upsertClaim(params, resolved, config.hostMode() !== "sidebar");
    },
    unbind: () => {
      releaseClaim();
    },
    claim: params => {
      upsertClaim(params, undefined, false);
    },
    focusSession: async sessionId => {
      if (!sessionId || sessionId === "normal-session") return;
      if (config.hostMode() === "sidebar") return;
      const frame = config.getSession();
      if (!frame) return;
      const resolved = (await frame.resolveBoundChatSession({ sessionId }).catch(() => null)) as
        | SpaceChatBindResolution
        | null;
      if (resolved) {
        upsertClaim({}, resolved, true);
      }
    },
    release: releaseClaim,
    clearSession: () => {
      if (config.hostMode() !== "sidebar") {
        const current = untracked(claimsById)[claimId];
        if (current) {
          upsertClaim(
            {},
            {
              status: "unbound",
              sessionId: null,
              workspaceId: current.boundWorkspaceId,
              workspacePath: current.boundWorkspacePath,
            },
            true,
          );
        }
      }
    },
    setDraft: text => {
      if (config.hostMode() === "sidebar") {
        void openCompactChat("miniapp", { draft: text, focusOnly: true, claimId });
      } else {
        openMiniAppCompanionChat({ draft: text, claimId });
      }
    },
    open: async params => {
      const draft = readOptionalString(params.draft ?? params.text) || undefined;
      if (config.hostMode() === "sidebar") {
        return openCompactChat("miniapp", { draft, focusOnly: true, claimId });
      }
      return openMiniAppCompanionChat({ draft, claimId });
    },
    toggle: async params => {
      const draft = readOptionalString(params.draft ?? params.text) || undefined;
      if (config.hostMode() === "sidebar") {
        return toggleCompactChat("miniapp", { draft, focusOnly: true, claimId });
      }
      return toggleMiniAppCompanionChat({ draft, claimId });
    },
    close: () => {
      if (config.hostMode() !== "sidebar") {
        closeMiniAppCompanionChat();
      }
    },
    acceptHandoff: (requestId, sessionId, workspaceId) => {
      const session = readOptionalString(sessionId);
      const handoff = claimHandoff(requestId, session === "normal-session" ? undefined : session, readOptionalString(workspaceId));
      handoff?.finish?.();
      return handoff?.requestId;
    },
    beginAgentRun: (requestId, sessionId) => claimHandoff(requestId, sessionId)?.finish,
    resolveSubmitTarget,
    onTurnSubmitted,
    onSessionCreated: result => {
      const sessionId = readOptionalString(result.sessionId);
      const workspaceId = readOptionalString(result.workspaceId);
      const workspacePath = readOptionalString(result.workspacePath);
      const sessionName = readOptionalString(result.sessionName);
      if (!sessionId) return;
      const device = fleetActive() ? (config.deviceId() || deviceContext()) : "";
      if (workspaceId) {
        rememberWorkspaceSessionSummaries(device, [{
          sessionId,
          sessionName: sessionName || config.appName(),
          workspaceId,
          ...(device ? { deviceId: device } : {}),
          status: "active",
          persistedStatus: "active",
          createdAt: Date.now(),
          lastActiveAt: Date.now(),
          lastUpdated: Date.now(),
          messageCount: 0,
        }]);
        refreshCreatedSessionRow(workspaceId, device, sessionId);
        void refreshSessionsSilently();
      }
      if (config.hostMode() !== "sidebar") {
        upsertClaim(
          {},
          { status: "found", sessionId, workspaceId: workspaceId || null, workspacePath },
          true,
        );
      }
    },
    getHostMode: () => config.hostMode(),
    complete: params => {
      const requestId = readOptionalString(params.requestId);
      if (!requestId || activeRequests.delete(requestId)) return null;
      if (pendingHandoffs.get(requestId)?.claimId !== claimId) return null;
      if (typeof params.error === "string" && params.error.trim()) {
        settleHandoff(requestId, { error: params.error.trim() });
      } else if (params.passThrough === true) {
        settleHandoff(requestId, { passThrough: true });
      } else {
        settleHandoff(requestId, { accepted: true });
      }
      return null;
    },
  };
}

/** Convenience title accessor for the companion floating window header. */
export const companionHeaderTitle = computed<string>(() => {
  if (companionSessionId()) return companionSessionTitle();
  const claim = activeCompanionMiniAppClaim();
  return claim?.title || claim?.appName || tr("nav.newSession");
});

export { companionMissingSessionNotice };
