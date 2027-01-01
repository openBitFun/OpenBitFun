import { mount, signal, Text, View } from "nsh";
import { getAppearancePreset, textStyle, type Skin } from "../../src/theme";
import { SkinBackdrop } from "../../src/ui/SkinBackdrop";
import { ToastHost } from "../../src/ui/overlays";

function Scene() {
  const base = getAppearancePreset("openbitfun-cyber").palette;
  const colors = { ...base, accent: base.warning };
  const look: Skin = {
    gradient: colors.accent, pattern: "grid", patternOpacity: 7, spacing: 36, motion: "scan",
    stripes: true, corners: true, mediaOpacity: 25,
    media: { kind: "image", src: "https://cdn.example.org/image.png" },
  };
  const modes = {
    grid: { ...look, media: undefined },
    image: look,
    video: { ...look, pattern: "diagonal", motion: "particles", media: { kind: "video", src: "https://cdn.example.org/clip.mp4" } },
    dots: { ...look, pattern: "dots", motion: "pulse", media: undefined },
    lines: { ...look, pattern: "scanlines", motion: undefined, media: undefined },
    cut: { shape: "cut", mediaOpacity: 25, spacing: 36, patternOpacity: 8 },
    preview: look,
    off: undefined,
  } satisfies Record<string, Skin | undefined>;
  const current = signal<keyof typeof modes>("grid");
  const preview = () => current() === "preview";
  return <View style={{ flex: 1, backgroundColor: colors.canvas }}>
    <View style={{ width: "100%", height: preview() ? 54 : 380 }}>
      <If when={modes[current()]}>
        {skin => <SkinBackdrop skin={skin()} preview={preview()} colors={colors} />}
      </If>
    </View>
    <Each of={Object.keys(modes) as (keyof typeof modes)[]}>
      {mode => <View role="button" accessibilityLabel={mode()} onPress={() => current.set(mode())}>
        <Text style={textStyle("body", { color: colors.text })}>{mode()}</Text>
      </View>}
    </Each>
    <ToastHost />
  </View>;
}

mount(Scene);
