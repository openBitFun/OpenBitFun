import { Image, View, type StyleProp, type ViewStyle } from "nsh";
import { Glyph, IconArtwork, sizeToken, token, toneInk, UiTheme, type GlyphArtwork, type Tone, type UiIconResolver } from "./appearance";
import { iconSource, iconStrokeWidth } from "./iconArtwork";

export { iconNames, iconSvgMarkup, isLibraryIconName, type LibraryIconName } from "./iconArtwork";

type IconScale = "2xs" | "xs" | "sm" | "md" | "lg";
type IconTone = Tone | "inherit" | "primary" | "disabled";
const iconSizes = { "2xs": "size2xs", xs: "sizeXs", sm: "sizeSm", md: "sizeMd", lg: "sizeLg" } as const;

export function Icon(props: { name?: string; paths?: GlyphArtwork; label?: string; size?: number | IconScale; artwork?: UiIconResolver;
  tone?: IconTone; tint?: string; strokeWidth?: number; filled?: boolean; style?: StyleProp<ViewStyle>; testID?: string }) {
  const length = () => typeof props.size === "number" ? props.size : sizeToken(`control.icon.${iconSizes[props.size ?? "lg"]}`);
  const strokeWidth = () => props.strokeWidth ?? UiTheme()?.iconStrokeWidth;
  const width = () => strokeWidth() ?? iconStrokeWidth(length());
  const color = () => {
    const tone = props.tone;
    return props.tint ?? (tone === "disabled" ? token("color.content.disabled")
      : toneInk(tone === "inherit" || tone === "primary" ? "default" : tone));
  };
  return <View testID={props.testID} role={props.label ? "image" : undefined} accessibilityLabel={props.label} accessibilityElementsHidden={!props.label}
    style={[{ width: length(), height: length(), flexShrink: 0, alignItems: "center", justifyContent: "center", pointerEvents: "none" }, props.style]}>
    <If when={props.paths} else={
      <IconArtwork name={props.name} size={length()} width={strokeWidth()} color={color()} resolver={props.artwork} testID={props.testID}>
        <If when={iconSource(props.name, width(), props.filled)}>{url => <Image src={url()} accessibilityElementsHidden
          style={{ width: length(), height: length(), tintColor: props.name === "turn" || props.name === "progress-25" ? props.tint : color(), objectFit: "contain" }} />}</If>
      </IconArtwork>
    }>
      {glyph => <Glyph paths={glyph()} size={length()} color={color()} width={strokeWidth()} testID={props.testID} />}
    </If>
  </View>;
}

type NamedIconProps = Omit<Parameters<typeof Icon>[0], "name" | "paths">;
export function SessionIcon(props: NamedIconProps) { return <Icon {...props} name="session" />; }
export function LayersPlusIcon(props: NamedIconProps) { return <Icon {...props} name="layers-plus" />; }
