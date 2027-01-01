import type { ViewStyle } from "nsh";
import type { UiAppearance } from "../../../../design-system/packages/nsh-ui/src/appearance";
import {
  activePaneSkin, activeSkin, palette, skinRegion, skinShapeStyle, space, WorkspaceMediaContext,
  type Palette, type PaneSkin, type Skin,
} from "../theme";

export { skinPaint } from "../theme";

type Surface = "button" | "icon" | "composer" | "card" | "bubble" | "navigation" | "pane";

interface SurfaceOptions {
  /** A swatch previews its own skin, independently of the active one. */
  skin?: Skin | PaneSkin;
  palette?: Palette;
  primary?: boolean;
  selected?: boolean;
  quiet?: boolean;
  dragging?: boolean;
}

export function paneSelectionFill(selected?: boolean): string | undefined {
  return selected ? activePaneSkin()?.selection : undefined;
}

export function paneSelectionText(selected?: boolean): string | undefined {
  return selected ? activePaneSkin()?.selectionText : undefined;
}

/** A selected row owns its text and hover paint. Never recolor the entire pane's content. */
export function navigationAppearance(selected: boolean | undefined, base: UiAppearance): UiAppearance {
  const fill = paneSelectionFill(selected);
  const ink = paneSelectionText(selected);
  if (!fill || !ink) return base;
  return { ...base, tokens: { ...base.tokens,
    "color.selection.surface": fill,
    "color.action.neutral.surfaceHover": fill,
    "color.accent.surfaceSubtle": fill,
    "color.content.primary": ink,
    "color.content.secondary": ink,
    "color.content.muted": ink,
    "color.content.caption": ink,
    "color.focus.ring": ink,
  } };
}

/** Only the auxiliary shell draws its canvas. Native content still paints its own opaque backing. */
export function toolCanvas(): string {
  return skinRegion() === "auxiliary" && (activePaneSkin() || WorkspaceMediaContext()()) ? "transparent" : palette().canvas;
}

/** Preserve the original document and tool row styling outside the inspector. */
export function toolRowStyle(selected: boolean): ViewStyle | undefined {
  return skinRegion() === "auxiliary" && (activePaneSkin() || activeSkin()?.shape)
    ? skinSurfaceStyle("navigation", { selected }) : undefined;
}

/** Apply paint inside the existing frame. Never change padding or the layout of hit targets. */
export function skinSurfaceStyle(surface: Surface, options: SurfaceOptions = {}): ViewStyle | undefined {
  const skin = "skin" in options ? options.skin : surface === "pane" ? activePaneSkin() : activeSkin();
  // A plain dock still inherits the workspace edge without copying wallpaper,
  // glass or borders that were only requested for the conversation.
  const inherited = surface === "pane" && !("skin" in options) ? activeSkin()?.shape : undefined;
  if (!skin) return inherited ? skinShapeStyle(inherited, "panel") : undefined;
  const colors = options.palette ?? palette();
  const pane = "isLight" in skin ? skin : undefined;
  const shape = (surface === "pane" ? skin.shape ?? inherited
    : surface === "navigation" ? options.selected ? pane?.selectedShape : undefined
    : surface === "composer" ? skin.composerShape
    : surface === "card" ? skin.cardShape
    : surface === "bubble" ? skin.bubbleShape
    : skin.buttonShape) ?? skin.shape;
  const style = skinShapeStyle(shape, surface === "button" || surface === "navigation" ? "control"
    : surface === "icon" || surface === "composer" ? surface : "panel");
  if (surface === "navigation") {
    if (options.selected && pane?.selection) {
      style.backgroundColor = pane.selection;
    } else if (options.selected && (shape || skin.outline)) {
      style.boxShadow = [{ inset: true, x: space.hair, y: 0, color: colors.chromeAccent }];
    }
    return style;
  }
  if (surface === "pane") {
    // Clip the full-size wallpaper and decoration to the same curved frame.
    if (shape === "rounded" || shape === "pill") style.overflow = "hidden";
    // Use an inset stroke and glow so an adjacent panel or resize handle stays clear.
    if (skin.outline || pane?.border) {
      style.outlineWidth = 1;
      style.outlineOffset = -1;
      style.outlineColor = pane?.border ?? colors.accentBorder;
    }
    if (skin.glow) style.boxShadow = [{ x: 0, y: 0, blur: space.lg, color: colors.accentBorder, inset: true }];
    if (skin.glass) style.backdropFilter = `blur(${space.lg}px)`;
    return style;
  }
  if (options.quiet) return style;
  if (skin.outline) {
    // An inset outline leaves the focus ring and the semantic border independent.
    style.outlineWidth = 1;
    style.outlineOffset = -1;
    style.outlineColor = options.primary ? colors.actionPrimaryFg : colors.accentBorder;
  }
  if (skin.glow && (options.primary || surface === "composer" || options.selected)) {
    // clip-path also trims exterior shadows. Keep the light inside cut faces.
    style.boxShadow = [{ x: 0, y: 0, blur: space.md, color: colors.accentBorder, inset: shape === "cut" }];
  }
  if (skin.glass && !options.dragging && !options.selected && (surface === "composer" || surface === "card")) {
    style.backgroundColor = colors.glassSurface;
    // Keep scrolling lists to a single translucent fill per card.
    if (surface === "composer") style.backdropFilter = `blur(${space.lg}px)`;
  }
  return style;
}
