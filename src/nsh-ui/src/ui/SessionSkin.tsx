import { computed, Text, untracked, View } from "nsh";
import { tr } from "../i18n";
import { WorkspaceMediaContext, regionPalette, regionSkin, space, textStyle, type Skin, type SkinRegion } from "../theme";
import { motionReduced } from "./motion";
import { mediaScope } from "./skinMedia";
import { Button } from "./primitives";
import { SkinBackdrop } from "./SkinBackdrop";

export function hasWorkspaceMedia(): boolean {
  const media = regionSkin("session")?.workspaceMedia;
  return !!media && (media.kind !== "video" || !motionReduced());
}

function externalSource(region: SkinRegion): string {
  const workspace = regionSkin("session")?.workspaceMedia;
  // One consent prompt in the session controls the whole backdrop.
  const media = workspace ? (region === "session" ? workspace : undefined) : regionSkin(region)?.media;
  if (!media?.src.startsWith("https://") || (media.kind === "video" && motionReduced())) return "";
  return media.src;
}

export function externalSkinHost(region: SkinRegion = "session"): string {
  const url = externalSource(region);
  return url ? new URL(url).hostname : "";
}

export function skinMediaAllowed(region: SkinRegion = "session"): boolean {
  return mediaScope().decisions().get(externalSource(region)) === true;
}

export function allowSkinMedia(allowed: boolean, region: SkinRegion = "session"): void {
  const url = externalSource(region);
  if (url) mediaScope().decisions.update(choices => new Map(choices).set(url, allowed));
}

export function SkinMediaPrompt(props: { region?: SkinRegion } = {}) {
  const region = () => props.region ?? "session";
  const pane = () => region() !== "session";
  const suffix = () => pane() ? "-" + region() : "";
  const pending = () => {
    const url = externalSource(region());
    return url && !mediaScope().decisions().has(url) ? externalSkinHost(region()) : "";
  };
  return <If when={pending()}>
    {host => {
      const show = () => tr("settings.appearance.showSkinMedia", { host: host() });
      return <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: space.sm, padding: space.sm }}>
        <If when={pane()}>
          <Text style={{ ...textStyle("caption", { color: regionPalette(region()).text }), width: "100%", textAlign: "center" }}>
            {show()}
          </Text>
        </If>
        <Button label={pane() ? tr("common.show") : show()} accessibilityLabel={show()} style={{ maxWidth: "100%" }}
          testID={"skin-allow-media" + suffix()} onPress={() => allowSkinMedia(true, region())} />
        <Button label={tr(pane() ? "common.hide" : "settings.appearance.hideSkinMedia")} variant="ghost"
          accessibilityLabel={tr("settings.appearance.hideSkinMedia")}
          testID={"skin-hide-media" + suffix()} onPress={() => allowSkinMedia(false, region())} />
      </View>;
    }}
  </If>;
}

function SelectedBackdrop(props: { skin: Skin; region: SkinRegion; workspace: boolean; overlay: boolean }) {
  const resolved = computed<Skin>(() => {
    const skin = props.skin;
    if (!skin.media || skin.media.src.startsWith("skin-video:") || skin.media.src.startsWith("skin-image:")) return skin;
    return skinMediaAllowed(props.region) ? skin : { ...skin, media: undefined };
  });
  return <SkinBackdrop region={props.region} workspace={props.workspace} overlay={props.overlay}
    skin={resolved()} colors={regionPalette(props.region)} />;
}

/** A single surface owns crop, video playback and motion across docked panes. */
export function WorkspaceSkin() {
  return <BackdropLayer region="session" workspace />;
}

export function SessionSkin(props: { region?: SkinRegion } = {}) {
  return <BackdropLayer region={props.region ?? "session"} />;
}

function BackdropLayer(props: { region: SkinRegion; workspace?: boolean }) {
  const overlay = () => !props.workspace && WorkspaceMediaContext()();
  const paint = (): Skin | undefined => {
    const session = regionSkin("session");
    const skin = regionSkin(props.region);
    if (props.workspace) {
      if (!WorkspaceMediaContext()() || !session?.workspaceMedia) return;
      const { workspaceMedia: media, mediaOpacity, spacing, patternOpacity } = session;
      return { media, mediaOpacity, spacing, patternOpacity };
    }
    if (!session?.workspaceMedia || !skin) return skin;
    // Keep the region's vector decorations. Outside a docked workspace
    // a standalone session (for example on a phone) owns the shared image.
    const media = !overlay() && props.region === "session" ? session.workspaceMedia : undefined;
    return { ...skin, media };
  };
  // A change of entry can precede the replacement of the theme catalog. Never
  // take the old theme's digest to the new entry while its settings load.
  const selection = computed(() => ({ skin: paint(), scope: untracked(mediaScope) }));
  // A refinement changes the theme ID even when its movie is unchanged.
  // Keep that decoder and its lease, but never reuse either across entries.
  const source = computed(() => selection().skin?.media?.src);
  const kind = computed(() => selection().skin?.media?.kind);
  const key = computed(() => ({ region: props.region, source: source(), kind: kind(), scope: mediaScope() }));
  const layers = () => {
    const { skin, scope } = selection();
    return skin && scope === mediaScope() ? [{ skin, key: key() }] : [];
  };
  return <Each of={layers()} key={item => item.key}>
    {item => <SelectedBackdrop skin={item().skin} region={item().key.region} workspace={!!props.workspace} overlay={overlay()} />}
  </Each>;
}
