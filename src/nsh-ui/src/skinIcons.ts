import { computed, signal } from "nsh";
import type { UiIconArtwork, UiIconResolver } from "../../../design-system/packages/nsh-ui/src/appearance";
import { iconAliasCanonical, isLibraryIconName } from "../../../design-system/packages/nsh-ui/src/iconArtwork";
import { getEntryConfig } from "./api";
import { backendConnection, entryDeviceId } from "./bridge";
import type { Skin } from "./theme";
import { waitForAppearanceWrite } from "./themeStore";

interface SharedIcon extends UiIconArtwork {
  retry: () => void;
}

// Equal digests on two devices must never share an in-flight request or image.
const iconScope = computed(() => ({
  connection: backendConnection(), entry: entryDeviceId(), images: new Map<string, SharedIcon>(),
}));

/** Importing an icon again can repair a missing file without changing the theme ID. */
export function retryFailedSkinIcons(): void {
  for (const icon of iconScope().images.values()) icon.retry();
}

function imageArtwork(digest: string): SharedIcon {
  const scope = iconScope();
  const previous = scope.images.get(digest);
  if (previous) return previous;
  const source = signal<string>();
  let users = 0;
  let failed = false;
  const mounted = () => users > 0 && iconScope() === scope && scope.images.get(digest) === item;
  const onError = () => {
    if (!mounted()) return;
    failed = true;
    source.set(undefined);
  };
  const load = async () => {
    failed = false;
    try {
      await waitForAppearanceWrite();
      if (!mounted()) return;
      const value = await getEntryConfig("appearance.skin_icon." + digest);
      if (!mounted()) return;
      // Check the PNG signature without copying or parsing the full data URL.
      if (typeof value === "string" && value.startsWith("data:image/png;base64,iVBORw0KGgo")) source.set(value);
      else onError();
    } catch {
      onError();
    }
  };
  const item: SharedIcon = {
    source: () => source(), fullColor: true, onError,
    retry() { if (failed && mounted()) void load(); },
    retain() {
      if (++users === 1) void load();
      return () => {
        if (--users > 0) return;
        if (scope.images.get(digest) === item) scope.images.delete(digest);
        source.set(undefined);
      };
    },
  };
  scope.images.set(digest, item);
  return item;
}

function pathArtwork(path: string, fill: boolean, weight: Skin["iconStyle"]): UiIconArtwork {
  // Unlike the built-in catalog, custom artwork lives only as long as its resolver.
  const urls = new Map<number, string>();
  const failed = signal(false);
  return {
    strokeWidth: weight === "thin" ? 1.25 : weight === "bold" ? 2.5 : undefined,
    source(width) {
      if (failed()) return;
      const stroke = fill ? 0 : width;
      if (!Number.isFinite(stroke) || stroke < 0) return;
      const cached = urls.get(stroke);
      if (cached) return cached;
      const paint = fill ? 'fill="currentColor"' :
        `fill="none" stroke="currentColor" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round"`;
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" ${paint}><path d="${path}"/></svg>`;
      const url = "data:image/svg+xml," + encodeURIComponent(svg);
      urls.set(stroke, url);
      return url;
    },
    onError: () => failed.set(true),
  };
}

/** Merge inherited session icons with a pane's overrides so overriding one
 * alias (e.g. `trash`) also supersedes its inherited sibling (`delete`). */
export function mergeSkinIcons(base?: Skin["icons"], pane?: Skin["icons"]): Skin["icons"] {
  if (!base || !pane) return pane ?? base;
  const overridden = new Set(Object.keys(pane).map(iconAliasCanonical));
  const merged: NonNullable<Skin["icons"]> = {};
  for (const [key, value] of Object.entries(base)) {
    if (!overridden.has(iconAliasCanonical(key))) merged[key as keyof typeof merged] = value;
  }
  return { ...merged, ...pane };
}

/** Only named catalog glyphs may be replaced. The backend validates path
 * geometry. Independently keep markup and non-local image URLs out of NSH. */
export function createSkinIconResolver(skin?: Skin): UiIconResolver | undefined {
  const icons = skin?.icons;
  if (!icons || typeof icons !== "object" || Array.isArray(icons)) return;
  const paths = new Map<string, UiIconArtwork>();
  const canonicalOwners = new Map<string, string>();
  for (const key of Object.keys(icons)) {
    if (!isLibraryIconName(key)) continue;
    const canonical = iconAliasCanonical(key);
    if (!canonicalOwners.has(canonical) || key === canonical) {
      canonicalOwners.set(canonical, key);
    }
  }
  return name => {
    if (!isLibraryIconName(name)) return;
    const owner = Object.hasOwn(icons, name) ? name : canonicalOwners.get(iconAliasCanonical(name));
    if (!owner) return;
    const cached = paths.get(owner);
    if (cached) return cached;
    const icon = icons[owner as keyof typeof icons];
    if (!icon || typeof icon !== "object" || Array.isArray(icon)) return;
    if ("src" in icon) {
      if ("path" in icon || typeof icon.src !== "string" || !/^skin-icon:[a-f0-9]{64}$/.test(icon.src)) return;
      return imageArtwork(icon.src.slice("skin-icon:".length));
    }
    if (typeof icon.path !== "string" || !/^[ \t\r\n]*[Mm][ \t\r\n+\-.]*\d[MmLlHhVvCcSsQqTtAaZzEe0-9.,+\- \t\r\n]+$/.test(icon.path)
      || (icon.fill !== undefined && typeof icon.fill !== "boolean")) return;
    const artwork = pathArtwork(icon.path, !!icon.fill, skin.iconStyle);
    paths.set(owner, artwork);
    return artwork;
  };
}
