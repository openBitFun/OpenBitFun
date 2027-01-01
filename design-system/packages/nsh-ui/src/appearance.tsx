import { computed, effect, fontScale, Image, pixelRatio, platform, Text, context, type ImageProps, type JSX, type StyleProp, type TextStyle, type ViewStyle } from "nsh";
import { iconSource, iconStrokeWidth, type LibraryIconName } from "./iconArtwork";

export type UiSurfaceRole = "menu" | "menuItem" | "picker" | "pickerItem" | "tabBar" | "tab"
  | "dialog" | "field" | "badge" | "tooltip" | "toast" | "toolbar";

export interface UiSurfaceState {
  selected?: boolean;
  hovered?: boolean;
  pressed?: boolean;
  danger?: boolean;
  disabled?: boolean;
}

export interface UiSurfacePaint {
  style?: ViewStyle;
  ink?: string;
}

type ShapeRole = "button" | "icon" | "card" | "control";
type ShapeStyle = Pick<ViewStyle, "borderRadius" | "clipPath">;

/** The host owns the bytes and can share an image across mounted glyphs. */
export interface UiIconArtwork {
  source: (strokeWidth: number) => string | undefined;
  strokeWidth?: number;
  fullColor?: boolean;
  retain?: () => () => void;
  onError: () => void;
}
export type UiIconResolver = (name: string) => UiIconArtwork | undefined;

export interface UiAppearance {
  iconArtwork?: UiIconResolver;
  /** Optional stroke-width override (e.g. skin `iconStyle`: thin/bold) for shared icons and glyphs. */
  iconStrokeWidth?: number;
  /** Optional geometry for controls that own their colors and interaction states. */
  shapeStyle?: (role: ShapeRole) => ShapeStyle | undefined;
  /** Optional host paint for an existing control. Layout and interaction stay in the component. */
  surfacePaint?: (role: UiSurfaceRole, state?: UiSurfaceState) => UiSurfacePaint;
  tokens: Readonly<Record<string, string | number>>;
  fontFamily: string;
  monospace: string;
  scaleText?: (size: number) => number;
  artwork?: { solidMark?: ImageProps["src"]; appIcon?: ImageProps["src"] };
}

const AppearanceContext = context<() => UiAppearance | null>(() => null);

// A painted toolbar supplies ink to transparent descendants without changing
// the theme tokens used by filled actions, status colors or popovers.
export const SurfaceInk = context<() => string | undefined>(() => undefined);
export const surfaceInk = () => SurfaceInk()();

function AppearanceProvider(props: { value: UiAppearance | null; children?: JSX.Element }) {
  // Resolve inherited appearance before installing this provider, and keep
  // the value reactive when the system scheme or app preference changes.
  const read = computed(() => props.value);
  read();
  return <AppearanceContext.Provider value={read}>{props.children}</AppearanceContext.Provider>;
}

export const UiTheme = Object.assign(() => AppearanceContext()(), { Provider: AppearanceProvider });

export function DesignSystemProvider(props: { appearance: UiAppearance; children: JSX.Element }) {
  return <UiTheme.Provider value={props.appearance}>{props.children}</UiTheme.Provider>;
}

export const ThemeRoot = DesignSystemProvider;

export function useAppearance(): UiAppearance {
  const appearance = UiTheme();
  if (!appearance) throw new Error("A UI appearance is required");
  return appearance;
}

const defaultSurface: UiSurfacePaint = {};

export function surfacePaint(role: UiSurfaceRole, state?: UiSurfaceState, appearance = UiTheme()): UiSurfacePaint {
  return appearance?.surfacePaint?.(role, state) ?? defaultSurface;
}

export function surfaceShape(style?: ViewStyle): ShapeStyle | undefined {
  if (style && (style.borderRadius !== undefined || style.clipPath)) {
    return { borderRadius: style.borderRadius, clipPath: style.clipPath };
  }
}

// Hosts can supply more specific geometry in a style list, e.g. for a selected
// row. Copy only that geometry onto the inset face, never layout or hit slop.
function localShape(style: StyleProp<ViewStyle>): ShapeStyle | undefined {
  if (!style) return;
  if (!Array.isArray(style)) return surfaceShape(style as ViewStyle);
  for (let i = style.length - 1; i >= 0; i--) {
    const shape = localShape(style[i]);
    if (shape) return shape;
  }
}

export function shapeStyle(role: ShapeRole, local?: StyleProp<ViewStyle>): ShapeStyle | undefined {
  const shape = UiTheme()?.shapeStyle?.(role);
  // A local radius replaces a cut mask completely, including on the inner face.
  return shape && (localShape(local) ?? shape);
}

export function token(name: string, appearance = useAppearance()): string {
  const value = appearance.tokens[name];
  if (typeof value !== "string") throw new Error(`Missing OpenBitFun design token ${name}`);
  return value;
}

export function sizeToken(name: string, appearance = useAppearance()): number {
  const value = appearance.tokens[name];
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const length = Number.parseFloat(value);
    if (Number.isFinite(length)) return value.endsWith("rem") ? length * 16 : length;
  }
  throw new Error(`Missing OpenBitFun dimension token ${name}`);
}

export const space = (step: number) => sizeToken(`space.${step}`);

/**
 * For slots that need a numerical height (native editors, tab indicators).
 * NSH applies the OS text multiplier to type, but not to layout dimensions.
 * Round the slot out to a device pixel. Keep the text's lineHeight unscaled.
 */
export function lineBoxHeight(lineHeight: number, scale = fontScale(), density = pixelRatio()): number {
  return Math.ceil(lineHeight * scale * density) / density;
}

export type UiFontWeight = "400" | "500" | "600" | "700";

/**
 * Normalizes a sans-serif UI font weight for the active OS font stack.
 *
 * Windows' built-in CJK UI faces (`Microsoft YaHei UI` / `Microsoft JhengHei UI`)
 * only ship `400` (Regular) and `700` (Bold), whereas `Segoe UI` / `Segoe UI Variable`
 * also render `500` (Medium) and `600` (Semibold). Requesting `500` or `600` on
 * Windows splits mixed Latin + Chinese text onto mismatched stroke weights
 * (`500` vs `400`, or `600` vs `700`). Snapping non-mono UI weights to Windows'
 * two optically matched weights (`500 -> 400`, `600 -> 700`) keeps mixed Latin
 * and CJK balanced while leaving macOS, Linux, mobile, web, and monospace
 * (`Fira Code`) unchanged.
 */
export function uiFontWeight(
  weight: TextStyle["fontWeight"] | number | undefined,
  targetOs: string = platform.os,
): TextStyle["fontWeight"] {
  const raw = weight == null ? "400" : String(weight);
  const normalized = raw === "normal" ? "400" : raw === "bold" ? "700" : raw;
  if (targetOs !== "windows") return normalized as TextStyle["fontWeight"];
  if (normalized === "500") return "400";
  if (normalized === "600") return "700";
  return normalized as TextStyle["fontWeight"];
}

/**
 * Font weight for selected/active rows in menus, pickers, and choice lists that
 * distinguish selection by weight (`"500"` vs `"400"` on Apple/Linux). Promotes
 * to `"700"` on Windows so CJK labels (which lack a `500` face) keep a clear
 * weight distinction against `"400"` unselected rows.
 */
export function selectedRowFontWeight(targetOs: string = platform.os): UiFontWeight {
  return targetOs === "windows" ? "700" : "500";
}

export function textRecipe(role: string, leading = `${role}.lineHeight`): TextStyle {
  const { fontFamily, scaleText } = useAppearance();
  const base = sizeToken(`${role}.fontSize`);
  const fontSize = scaleText?.(base) ?? base;
  const rawWeight = String(sizeToken(`${role}.fontWeight`)) as TextStyle["fontWeight"];
  return { fontFamily, fontSize, lineHeight: Math.round(fontSize * sizeToken(leading)),
    fontWeight: role.startsWith("type.code.") ? rawWeight : uiFontWeight(rawWeight),
    letterSpacing: fontSize * sizeToken(`${role}.letterSpacing`) };
}

export function focusPaint(offset = sizeToken("focus.offset")): ViewStyle {
  return { outlineColor: token("color.focus.ring"), outlineWidth: sizeToken("focus.width"), outlineOffset: offset };
}

export type Tone = "default" | "secondary" | "muted" | "accent" | "success" | "warning" | "danger" | "info";

export const ink: Record<Tone, string> = {
  default: "color.content.primary",
  secondary: "color.content.secondary",
  muted: "color.content.muted",
  accent: "color.accent.default",
  success: "color.status.success.content",
  warning: "color.status.warning.content",
  danger: "color.status.danger.content",
  info: "color.status.info.content",
};

export function toneInk(tone: Tone = "default"): string {
  const inherited = tone === "default" || tone === "secondary" || tone === "muted" ? surfaceInk() : undefined;
  return inherited ?? token(ink[tone]);
}

export function TextLabel(props: {
  children?: JSX.Element;
  tone?: Tone;
  size?: number;
  lineHeight?: number;
  weight?: TextStyle["fontWeight"];
  heading?: number;
  mono?: boolean;
  style?: StyleProp<TextStyle>;
  testID?: string;
}) {
  return (
    <Text testID={props.testID} role={props.heading ? "header" : undefined} accessibilityLevel={props.heading}
      style={[{
        fontFamily: props.mono ? useAppearance().monospace : useAppearance().fontFamily,
        color: toneInk(props.tone), fontSize: props.size ?? 14,
        fontWeight: props.mono ? (props.weight ?? "400") : uiFontWeight(props.weight ?? "400"),
        lineHeight: props.lineHeight ?? Math.round((props.size ?? 14) * 1.5),
        flexShrink: 0, userSelect: "text",
      }, props.style]}>
      {props.children}
    </Text>
  );
}

export type GlyphArtwork = readonly string[] | LibraryIconName;

/** Keep the built-in image while waiting for artwork or after a decoder error.
 * A resource subscription exists only for an overridden, mounted icon. */
export function IconArtwork(props: {
  name?: string; size: number; width?: number; color: string; resolver?: UiIconResolver;
  testID?: string; children?: JSX.Element;
}) {
  const artwork = () => props.name ? (props.resolver ?? UiTheme()?.iconArtwork)?.(props.name) : undefined;
  return <If when={artwork()} else={props.children}>{asset => {
    effect(() => asset().retain?.());
    const width = () => props.width ?? asset().strokeWidth ?? UiTheme()?.iconStrokeWidth ?? iconStrokeWidth(props.size);
    return <If when={asset().source(width())} else={props.children}>{url =>
      <Image testID={props.testID && props.testID + "-artwork"} src={url()} accessibilityElementsHidden
        onError={asset().onError} style={{ width: props.size, height: props.size, flexShrink: 0, objectFit: "contain",
          tintColor: asset().fullColor ? undefined : props.color, pointerEvents: "none" }} />
    }</If>;
  }}</If>;
}

const pathSources = new Map<string, string>();

function pathsSource(paths: readonly string[], strokeWidth: number): string {
  const width = Number.isFinite(strokeWidth) && strokeWidth > 0 ? strokeWidth : 2;
  const key = `${width}:${paths.join("|")}`;
  const cached = pathSources.get(key);
  if (cached) return cached;
  const shapes = paths.map(path => `<path d="${path}"/>`).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round">${shapes}</svg>`;
  const url = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  pathSources.set(key, url);
  return url;
}

export function Glyph(props: {
  paths: GlyphArtwork;
  size: number;
  tone?: Tone;
  color?: string;
  width?: number;
  testID?: string;
}) {
  const color = computed(() => props.color ?? toneInk(props.tone));
  const strokeWidth = () => props.width ?? UiTheme()?.iconStrokeWidth;
  const src = () => typeof props.paths === "string"
    ? iconSource(props.paths as LibraryIconName, strokeWidth())
    : pathsSource(props.paths, strokeWidth() ?? 2);
  return <IconArtwork name={typeof props.paths === "string" ? props.paths : undefined} testID={props.testID}
    size={props.size} width={strokeWidth()} color={color()}>
    <Image accessibilityElementsHidden src={src()}
      style={{ width: props.size, height: props.size, flexShrink: 0, objectFit: "contain", tintColor: color(), pointerEvents: "none" }} />
  </IconArtwork>;
}
