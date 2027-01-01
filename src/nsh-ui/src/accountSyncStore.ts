// Account settings sync (Settings › Account and the Preferences caption).
//
// Display only. The backend owns sync (which settings travel, how the
// account's devices exchange them peer to peer, how a conflict resolves; no
// server keeps them) and reports its state through
// `account_settings_sync_status` and the `account://settings-sync-state`
// event; this store keeps the latest answer. When account values land on this
// device the backend sends `account://settings-applied`, and the surface
// re-reads what it draws from the host (sidebar, font, content width, send
// policy; the locale listens on its own in `state.ts`).
//
// A host without the commands has no account sync: the caption hides and the
// Account page says so.

import { effect, signal, untracked } from "nsh";
import { entryDeviceId, fleetActive, fleetDeviceContext, invokeCommand, listenEvent } from "./bridge";
import { syncContentWidthFromHost } from "./contentWidthStore";
import { loadFontPreference } from "./fontPreferenceStore";
import { isCommandUnavailable } from "./hostCommands";
import { loadPermissions } from "./permissionPolicyStore";
import { refreshSendPolicy } from "./sendPolicyStore";
import { refreshLoadedGeneralControl, refreshLoadedSettingsValues } from "./settingsStore";
import { loadKeybindings } from "./shortcutsStore";
import { syncSidebarPinsFromHost } from "./sidebarNavigationStore";
import { syncAppearanceFromHost } from "./themeStore";

export const SETTINGS_SYNC_STATE_EVENT = "account://settings-sync-state";
export const SETTINGS_APPLIED_EVENT = "account://settings-applied";

/** The phase the backend reports; an unknown value draws as unavailable. */
export type AccountSyncPhase =
  | "off"
  | "signed_out"
  | "syncing"
  | "synced"
  | "offline"
  | (string & {});

/** Mirror of `settings_sync::SyncStatus` (camelCase). */
export interface AccountSyncStatus {
  enabled?: boolean;
  phase?: AccountSyncPhase;
  pending?: number;
  lastSyncedAtMs?: number | null;
  /** The account's other devices that sync, and how many are online. */
  peers?: number;
  peersOnline?: number;
  /** Whether "Synced with your account" applies (the backend decides). */
  active?: boolean;
  groups?: string[];
  /** Older hosts may still sync the selected theme and saved themes. */
  themesDeviceLocal?: boolean;
}

export type AccountSyncLoad = "idle" | "loading" | "ready" | "unsupported" | "failed";

export const accountSync = signal<AccountSyncStatus | null>(null);
export const accountSyncLoad = signal<AccountSyncLoad>("idle");
export const accountSyncBusy = signal(false);
export const accountSyncNote = signal("");
export const accountSyncWriteError = signal("");

export function clearAccountSyncWriteError(): void {
  accountSyncWriteError.set("");
}

function isForThisEntry(origin: string): boolean {
  if (!fleetActive()) return true;
  const entry = entryDeviceId();
  return !entry || !origin || origin === entry;
}

let subscribed = false;
let entryRevision = 0;
let statusRead = 0;
const appliedListeners = new Set<(keys: string[]) => void>();

/** Runs `listener` after account values were applied on this device. */
export function onAccountSettingsApplied(listener: (keys: string[]) => void): () => void {
  appliedListeners.add(listener);
  subscribe();
  return () => appliedListeners.delete(listener);
}

function subscribe(): void {
  if (subscribed) return;
  subscribed = true;
  listenEvent<AccountSyncStatus>(SETTINGS_SYNC_STATE_EVENT, (payload, meta) => {
    if (!isForThisEntry(meta.origin)) return;
    if (payload && typeof payload === "object") {
      statusRead++;
      accountSync.set(payload);
      accountSyncLoad.set("ready");
      accountSyncNote.set("");
    }
  });
  listenEvent<{ keys?: unknown }>(SETTINGS_APPLIED_EVENT, (payload, meta) => {
    const keys = Array.isArray(payload?.keys) ? payload.keys.map(String) : [];
    if (!keys.length || keys.includes("app.flow_chat.send_during_turn")) {
      void refreshSendPolicy(meta.origin || undefined);
    }
    if (!meta.origin || meta.origin === fleetDeviceContext()) {
      void refreshLoadedSettingsValues();
      if (!keys.length || keys.includes("app.auto_update")) void refreshLoadedGeneralControl();
      if (!keys.length || keys.some(key => key === "app.flow_chat.show_permission_mode_control" || key.startsWith("tool_permissions."))) {
        void loadPermissions();
      }
    }
    if (!isForThisEntry(meta.origin)) return;
    for (const listener of appliedListeners) {
      try {
        listener(keys);
      } catch (error) {
        console.warn(`Applying account settings failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  });
}

/** Reads the backend's sync state (and subscribes to its changes once). */
export async function loadAccountSync(): Promise<void> {
  subscribe();
  // The save returns the authoritative state. Reopening Profile while it
  // runs must not start a competing read of the previous value.
  if (accountSyncBusy()) return;
  const read = ++statusRead;
  if (accountSyncLoad() === "idle") accountSyncLoad.set("loading");
  accountSyncWriteError.set("");
  try {
    const status = await invokeCommand<AccountSyncStatus>("account_settings_sync_status", {});
    if (read !== statusRead) return;
    accountSync.set(status ?? null);
    accountSyncLoad.set("ready");
    accountSyncNote.set("");
  } catch (error) {
    if (read !== statusRead) return;
    accountSync.set(null);
    accountSyncLoad.set(isCommandUnavailable(error, "account_settings_sync_status") ? "unsupported" : "failed");
    accountSyncNote.set(error instanceof Error ? error.message : String(error));
  }
}

/** Turns account sync on or off for this device; the backend answers the new state. */
export async function setAccountSyncEnabled(enabled: boolean): Promise<void> {
  if (accountSyncBusy()) return;
  const revision = entryRevision;
  statusRead++;
  accountSyncBusy.set(true);
  accountSyncWriteError.set("");
  try {
    const status = await invokeCommand<AccountSyncStatus>("account_settings_sync_set", { enabled });
    if (revision !== entryRevision) return;
    accountSync.set(status ?? null);
    accountSyncNote.set("");
  } catch (error) {
    if (revision !== entryRevision) return;
    const message = error instanceof Error ? error.message : String(error ?? "");
    accountSyncNote.set(message);
    accountSyncWriteError.set(message.trim() || "save_failed");
  } finally {
    if (revision === entryRevision) accountSyncBusy.set(false);
  }
}

/** Whether the Preferences pages say "Synced with your account". */
export function accountSyncCaptionShown(): boolean {
  return accountSync()?.active === true;
}

/** Only promise a local theme when the entry advertises that behavior. */
export function themesDeviceLocal(): boolean {
  return accountSync()?.themesDeviceLocal === true;
}

let initialized = false;

/**
 * Reads the sync state, and re-reads what this surface draws from the host
 * whenever account values were applied on the device.
 */
export function initAccountSync(): void {
  if (initialized) return;
  initialized = true;
  onAccountSettingsApplied(keys => {
    // Older entries can still apply these two records. Sidebar and width
    // changes never require fetching the theme catalog or touching playback.
    if (!themesDeviceLocal() && (keys.includes("appearance.selection") || keys.includes("appearance.generated_themes"))) {
      void syncAppearanceFromHost();
    }
    void loadFontPreference();
    void syncContentWidthFromHost();
    void syncSidebarPinsFromHost();
    void loadKeybindings();
  });
  // A controller can fail over between hosts with different sync policies.
  let entry = untracked(entryDeviceId);
  effect(() => {
    const next = entryDeviceId();
    if (!next || next === entry) return;
    const changed = entry !== null;
    entry = next;
    if (!changed) return;
    entryRevision++;
    accountSyncBusy.set(false);
    accountSync.set(null);
    accountSyncLoad.set("loading");
    untracked(() => void loadAccountSync());
  });
  void loadAccountSync();
}
