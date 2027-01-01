// The appearance this surface shows.
//
// Preserves `openbitfun.nsh.appearance.v1` ("system" | "light" | "dark") and
// persists specific preset selections under `openbitfun.nsh.appearance-id.v1`,
// keeping NSH's native widgets (`Terminal`, `DiffView`, `Editor`, `TextView`,
// `Tree`) and custom scrollbars synced across launches and live switches.

import { Storage, batch, effect, setColorScheme, signal, untracked } from "nsh";
import { retryFailedSkinIcons } from "./skinIcons";
import { reuseRows, sameRecord } from "./rowReuse";
import { deleteEntryTheme, getEntryConfig, setEntryConfig, setEntryThemeMedia } from "./api";
import { backendConnection, entryDeviceId, localDesktopSettingsAvailable, windowShellId } from "./bridge";
import { controllerPort } from "./controller/controllerPort";
import {
  APPEARANCE_ID_STORAGE_KEY,
  APPEARANCE_STORAGE_KEY,
  appearanceId,
  appearanceMode,
  customThemes,
  getAppearancePreset,
  isAppearanceId,
  resolvedScheme,
  selectAppearancePreset,
  syncGlobalNativeTheme,
  type AppearanceId,
  type CustomTheme,
  type Skin,
  type SkinMediaRegion,
  resolvedAppearanceId,
} from "./theme";

/**
 * The entry keeps its own selection and saved themes. Every connected
 * surface using that entry reads its selection, including `system`.
 */
const HOST_SELECTION_PATH = "appearance.selection";
const HOST_THEMES_PATH = "appearance.custom_themes";
const LIGHT_SELECTION: AppearanceId = "openbitfun-light";
const DARK_SELECTION: AppearanceId = "openbitfun-dark";
// A previously missing local file may now exist under the very same digest.
// Only failed players observe this, so a healthy wallpaper keeps its lease.
export const skinMediaRevision = signal(0);
let appearanceRevision = 0;
let latestHostRead = 0;
let cachedCustomSelection = false;
let pendingSelection: { revision: number; write: Promise<unknown> } | undefined;

// The gateway browser keeps its built-in palette on this browser only.
// The desktop, native phone and a device's own LAN web page use the entry.
function browserLocalAppearance(): boolean {
  return controllerPort()?.kind === "web";
}

/** The host selection for what this surface shows now. */
export function currentAppearanceSelection(): string {
  const id = appearanceId();
  if (id) return id;
  const mode = appearanceMode();
  if (mode === "light") return LIGHT_SELECTION;
  if (mode === "dark") return DARK_SELECTION;
  return "system";
}

function storeOnHost(selection: string): void {
  const revision = ++appearanceRevision;
  if (browserLocalAppearance()) return;
  const write = setEntryConfig(HOST_SELECTION_PATH, selection);
  pendingSelection = { revision, write };
  void write.catch(() => {
    // An older or unreachable host keeps the choice in this surface only.
  }).finally(() => {
    if (pendingSelection?.revision === revision) pendingSelection = undefined;
  });
}

/** The host only serves private wallpaper bytes for its committed selection. */
export async function waitForAppearanceWrite(): Promise<void> {
  if (pendingSelection?.revision === appearanceRevision) await pendingSelection.write;
}

// Keep unrecognized paint instructions away from native media and Canvas.
// The host owns schema validation and the numeric ranges for all skin fields.
function renderableSkin(skin: Skin | undefined): boolean {
  if (skin === undefined) return true;
  if (!renderableSurface(skin) || !renderableMedia(skin.workspaceMedia)) return false;
  if (skin.controls !== undefined) {
    const controls = skin.controls;
    if (!controls || typeof controls !== "object" || Array.isArray(controls)) return false;
    for (const slot of Object.values(controls)) {
      if (!slot || typeof slot !== "object" || Array.isArray(slot)) return false;
      if (slot.fillOpacity !== undefined && !Number.isFinite(slot.fillOpacity)) return false;
      // Only accept the host's hex paint values before interpolating alpha.
      for (const value of [slot.background, slot.foreground, slot.hover, slot.hoverText,
        slot.selection, slot.selectionText, slot.border]) {
        if (value !== undefined && (typeof value !== "string" || !/^#[\da-f]{6}$/i.test(value))) return false;
      }
    }
  }
  return [skin.navigation, skin.auxiliary].every(pane =>
    pane === undefined || (renderableSurface(pane) && typeof pane.isLight === "boolean"
      && !!pane.palette && typeof pane.palette === "object" && !Array.isArray(pane.palette)));
}

function renderableSurface(skin: Skin): boolean {
  if (!skin || !Number.isSafeInteger(skin.spacing) || skin.spacing <= 0 ||
      !Number.isFinite(skin.patternOpacity) || !Number.isFinite(skin.mediaOpacity)) return false;
  if (skin.gradient !== undefined && !/^#[\da-f]{6}$/i.test(skin.gradient)) return false;
  return renderableMedia(skin.media);
}

function renderableMedia(media: Skin["media"]): boolean {
  if (media === undefined) return true;
  if (!media) return false;
  const { kind, src } = media;
  if (typeof src !== "string" || (kind !== "image" && kind !== "video")) return false;
  if (kind === "image" && /^skin-image:[\da-f]{64}$/.test(src)) return true;
  if (kind === "video" && /^skin-video:[\da-f]{64}$/.test(src)) return true;
  try {
    return src.startsWith("https://") && !!new URL(src).hostname;
  } catch {
    return false;
  }
}

/** Color validation belongs to the host. Only accept the supported wire shape here. */
async function readCustomThemes(): Promise<CustomTheme[]> {
  const themes = await getEntryConfig(HOST_THEMES_PATH);
  if (!Array.isArray(themes) || !themes.every(theme =>
    typeof theme?.id === "string" && theme.id.startsWith("custom-") &&
    typeof theme.label === "string" && typeof theme.isLight === "boolean" &&
    theme.palette && typeof theme.palette === "object" && !Array.isArray(theme.palette) && renderableSkin(theme.skin)
  )) throw new Error("The host returned an unsupported appearance collection.");
  // A committed Claw edit can be read again after reconnecting. Keep
  // unchanged rows (including an open background editor's draft) by identity.
  // The ID describes the seed, not the host's projected colors or capabilities.
  return reuseRows<CustomTheme>(customThemes(), themes, theme => theme.id, (held, fresh) => {
    const { palette, skin, ...metadata } = fresh;
    const { palette: oldPalette, skin: oldSkin, ...oldMetadata } = held;
    if (!sameRecord(metadata, oldMetadata) || !sameRecord(palette, oldPalette)) return fresh;
    return skin === oldSkin || JSON.stringify(skin) === JSON.stringify(oldSkin) ? held : fresh;
  });
}

/** Acknowledge an Agent's persisted change only after the selected palette is available. */
export async function applyAppearanceEffect(selection: string, optionId?: string): Promise<void> {
  if (browserLocalAppearance()) return;
  const revision = ++appearanceRevision;
  const custom = selection.startsWith("custom-");
  // A rolled-back creation can remove a theme while restoring a built-in or system.
  const refreshList = optionId === "delete-custom-theme" || optionId === "theme-media" || optionId === "theme-icon";
  const refresh = custom || optionId === "custom-theme" || refreshList;
  let themes: CustomTheme[] | undefined;
  if (refresh) {
    const connection = backendConnection();
    const entry = entryDeviceId();
    // Restoring a built-in does not depend on the host serving the custom list.
    themes = await readCustomThemes().catch(error => {
      if (custom || refreshList) throw error;
      return undefined;
    });
    if (revision !== appearanceRevision || backendConnection() !== connection || (entry && entry !== entryDeviceId())) {
      throw new Error("The selected appearance changed while loading the theme.");
    }
    if (custom && !themes?.some(theme => theme.id === selection)) {
      throw new Error(`The host has no appearance named ${selection}`);
    }
  }
  // Replacing a seed also replaces its ID. Publishing the list alone would
  // momentarily select the built-in fallback and tear down a playing movie.
  batch(() => {
    if (optionId === "theme-icon" || optionId === "custom-theme") retryFailedSkinIcons();
    if (optionId === "theme-media") skinMediaRevision.update(n => n + 1);
    const unchanged = custom && selection === appearanceId() && themes === customThemes();
    if (refresh) customThemes.set(themes);
    if (unchanged) return;
    if (selection === "system") applyLocalAppearance("system");
    else if (isAppearanceId(selection)) selectAppearancePreset(selection);
    else throw new Error(`The desktop UI has no appearance named ${selection || "(empty)"}`);
  });
}

/**
 * Refresh the entry's selection and catalog after an edit or reconnect.
 * Only a local host can inherit a pre-upgrade choice from this surface.
 * A phone or browser may have cached a different device's preset.
 */
export async function syncAppearanceFromHost(options: { initial?: boolean } = {}): Promise<void> {
  if (browserLocalAppearance()) return;
  const read = ++latestHostRead;
  const revision = appearanceRevision;
  const connection = backendConnection();
  const entry = entryDeviceId();
  let selection: unknown;
  let themes: CustomTheme[] | undefined;
  try {
    [selection, themes] = await Promise.all([
      getEntryConfig(HOST_SELECTION_PATH),
      // Older hosts only store the selection.
      readCustomThemes().catch(() => undefined),
    ]);
  } catch {
    return;
  }
  if (read !== latestHostRead || revision !== appearanceRevision ||
      backendConnection() !== connection || (entry && entry !== entryDeviceId())) return;
  if (typeof selection !== "string" || !selection.trim()) return;
  // The two reads can straddle an edit. Keep the last complete theme.
  if (selection.startsWith("custom-") && !themes?.some(theme => theme.id === selection)) return;
  batch(() => {
    const previous = customThemes();
    if (themes || options.initial) customThemes.set(themes);
    const local = currentAppearanceSelection();
    if (selection === local && (!selection.startsWith("custom-") ||
        previous?.find(row => row.id === selection) === themes?.find(row => row.id === selection))) return;
    if (options.initial && revision === 0 && selection === "system" && localDesktopSettingsAvailable()
        && !cachedCustomSelection && !local.startsWith("custom-")) {
      storeOnHost(local);
      return;
    }
    if (selection === "system") {
      applyLocalAppearance("system");
    } else if (isAppearanceId(selection)) {
      selectAppearancePreset(selection);
    }
  });
}

/** Delete the confirmed record on its original entry. The host owns the replacement selection. */
export async function deleteCustomTheme(theme: CustomTheme): Promise<void> {
  const connection = backendConnection();
  const entry = entryDeviceId();
  const sameHost = () => connection === backendConnection() && entry === entryDeviceId();
  await waitForAppearanceWrite();
  if (browserLocalAppearance() || !sameHost() || !theme.canDelete || !customThemes()?.includes(theme)) {
    throw new Error("The saved theme changed before deletion.");
  }
  const result = await deleteEntryTheme(theme.id);
  if (!sameHost() || !result?.configured || result.effectiveValue?.deletedId !== theme.id) {
    throw new Error("The settings host did not confirm theme deletion.");
  }
  // A desktop presenter may already have applied the mutation. Headless
  // entries only return a receipt, so refresh their catalog on this client.
  if (customThemes()?.some(saved => saved.id === theme.id)) {
    await syncAppearanceFromHost();
  }
  if (!sameHost() || !customThemes() || customThemes()?.some(saved => saved.id === theme.id)) {
    throw new Error("Could not verify the updated theme list.");
  }
}

export function canImportLocalThemeMedia(theme: CustomTheme): boolean {
  return !!theme.canImportLocalMedia && windowShellId() === "nsh-desktop" && localDesktopSettingsAvailable();
}

/** Only an in-process desktop can read the loopback URL granted by that same host. */
export function useLocalSkinMedia(): boolean {
  const theme = customThemes()?.find(item => item.id === resolvedAppearanceId());
  return !!theme && canImportLocalThemeMedia(theme);
}

export async function setCustomThemeMedia(
  theme: CustomTheme, region: SkinMediaRegion, source: File | { localPath: string } | NonNullable<Skin["media"]> | null,
  progress?: (fraction: number) => void,
): Promise<void> {
  const connection = backendConnection();
  const entry = entryDeviceId();
  const sameHost = () => connection === backendConnection() && entry === entryDeviceId();
  await waitForAppearanceWrite();
  if (browserLocalAppearance() || !sameHost() || !theme.canSetMedia ||
      (source && "localPath" in source && !canImportLocalThemeMedia(theme)) ||
      (region === "workspace" && !theme.canSetWorkspaceMedia) || !customThemes()?.includes(theme)) {
    throw new Error("The saved theme changed before the media edit.");
  }
  const before = skinMediaRevision();
  const result = await setEntryThemeMedia(theme.id, region, source, sameHost, progress);
  const id = result?.effectiveValue?.themeId;
  if (!sameHost() || !result?.configured || !id) {
    throw new Error("The settings host did not confirm the media edit.");
  }
  if (!customThemes()?.some(saved => saved.id === id)) await syncAppearanceFromHost();
  if (!sameHost() || !customThemes()?.some(saved => saved.id === id)) {
    throw new Error("Could not verify the updated theme.");
  }
  if (source && before === skinMediaRevision()) skinMediaRevision.update(n => n + 1);
}

/** Picks a preset (the swatch gallery) and keeps it on the host. */
export function chooseAppearancePreset(id: AppearanceId): void {
  if (!isAppearanceId(id)) return; // The entry may have changed while the menu was open.
  // Register the write before synchronous repaint can mount an image reader.
  storeOnHost(id);
  selectAppearancePreset(id);
}

export type AppearanceMode = "system" | "light" | "dark";

function isMode(value: unknown): value is AppearanceMode {
  return value === "system" || value === "light" || value === "dark";
}

/** Reads the remembered appearance preset or scheme and syncs native widgets. */
export async function loadAppearance(): Promise<void> {
  const revision = appearanceRevision;
  // Failover can resume every event stream without reporting a dropped event.
  // The first entry is hydrated by the app, and reconnects to it keep the same catalog.
  let previousEntry: string | null = null;
  effect(() => {
    if (browserLocalAppearance()) return;
    const entry = entryDeviceId();
    if (!entry || previousEntry === entry) return;
    const first = previousEntry === null;
    previousEntry = entry;
    if (first) return;
    untracked(() => {
      appearanceRevision += 1;
      customThemes.set(undefined);
      if (appearanceId()?.startsWith("custom-")) {
        appearanceId.set(null);
        syncGlobalNativeTheme();
      }
      void syncAppearanceFromHost();
    });
  });
  // Sync native widgets and scrollbars immediately for the initial scheme.
  syncGlobalNativeTheme();
  try {
    const [storedMode, storedPresetId] = await Promise.all([
      Storage.getItem(APPEARANCE_STORAGE_KEY),
      Storage.getItem(APPEARANCE_ID_STORAGE_KEY),
    ]);
    if (revision !== appearanceRevision) return;
    // The scheme is a first-frame approximation of a custom theme. Never migrate
    // that approximation back to the host as a user's explicit preset choice.
    cachedCustomSelection = storedPresetId?.startsWith("custom-") === true;
    // A cached custom scheme came from a device. Use the browser default
    // until the user chooses a built-in here, without touching the device.
    if (cachedCustomSelection && browserLocalAppearance()) return;
    if (isAppearanceId(storedPresetId)) {
      const preset = getAppearancePreset(storedPresetId);
      const scheme: "light" | "dark" = preset.isLight ? "light" : "dark";
      appearanceId.set(storedPresetId);
      appearanceMode.set(scheme);
      setColorScheme(scheme);
      syncGlobalNativeTheme();
      return;
    }
    if (isMode(storedMode)) {
      appearanceId.set(null);
      appearanceMode.set(storedMode);
      setColorScheme(storedMode);
      syncGlobalNativeTheme();
    }
  } catch {
    // Storage is a preference cache: an unreadable one keeps the host's scheme.
  }
}

/** Sets the scheme the host draws (native widgets included) and remembers it. */
export function applyAppearance(mode: AppearanceMode): void {
  applyLocalAppearance(mode);
  storeOnHost(currentAppearanceSelection());
}

/** Toggles whether interface colors follow the OS light/dark appearance. */
export function setFollowSystemAppearance(follow: boolean): void {
  if (follow) {
    applyAppearance("system");
    return;
  }
  chooseAppearancePreset(resolvedScheme("session") === "light" ? LIGHT_SELECTION : DARK_SELECTION);
}

/** Applies a local appearance scheme without writing back to the host. */
export function applyLocalAppearance(mode: AppearanceMode): void {
  appearanceId.set(null);
  appearanceMode.set(mode);
  try {
    setColorScheme(mode);
  } catch {
    // Ignore if host forbids runtime scheme override.
  }
  syncGlobalNativeTheme();
  void Storage.setItem(APPEARANCE_STORAGE_KEY, mode).catch(() => {
    // A full store still shows the choice for this run.
  });
  void Storage.removeItem(APPEARANCE_ID_STORAGE_KEY).catch(() => {});
}

/** Flips between the two schemes the app draws, leaving `system` behind. */
export function toggleAppearance(): void {
  applyAppearance(resolvedScheme("session") === "dark" ? "light" : "dark");
}
