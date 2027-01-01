import { Picker, Text, View, signal } from "nsh";
import { entryDeviceId, pickLocalThemeFile } from "../bridge";
import { fleetDeviceById } from "../fleetStore";
import { basename, extensionOf, formatBytes, formatPercent } from "../format";
import { localizeHostError, tr } from "../i18n";
import { isRemotePeerContext, unnamedHostInline } from "../shared/deviceScope";
import { customThemes, palette, space, textStyle, type CustomTheme, type Skin, type SkinMediaRegion } from "../theme";
import { canImportLocalThemeMedia, setCustomThemeMedia } from "../themeStore";
import { ModalDialog, pushToast } from "../ui/overlays";
import { Button, InlineBanner, SegmentedTabs } from "../ui/primitives";
import { ProgressBar } from "../ui/ProgressBar";

const regions = ["session", "navigation", "auxiliary"] as const;
const workspaceRegions = ["workspace", ...regions] as const;
const extensions = ["mp4", "webm", "webp", "png", "jpg", "jpeg"];
type MediaDraft = File | { localPath: string } | null;
const regionLabel = (region: SkinMediaRegion) => tr(region === "workspace" ? "settings.appearance.mediaWorkspace"
  : region === "session" ? "settings.appearance.mediaSession"
  : region === "navigation" ? "settings.appearance.mediaNavigation" : "settings.appearance.mediaAuxiliary");

/** Keep the selection on the controller until Save. Switching regions discards the draft. */
export function ThemeMediaDialog(props: { theme: CustomTheme; onClose: () => void }) {
  const available = () => props.theme.canSetWorkspaceMedia === true ? workspaceRegions : regions;
  const region = signal<SkinMediaRegion>(available()[0]);
  const workspace = () => region() === "workspace";
  const draft = signal<MediaDraft>(); // undefined = untouched, null = remove this region's media
  const picking = signal(false);
  const saving = signal(false);
  const progress = signal(0);
  const error = signal("");
  const busy = () => picking() || saving();
  const destination = () => fleetDeviceById(entryDeviceId() ?? "")?.name || unnamedHostInline();
  const media = (key: SkinMediaRegion = region()) => {
    if (key === "workspace") return props.theme.skin?.workspaceMedia;
    return (key === "session" ? props.theme.skin : props.theme.skin?.[key])?.media;
  };
  const sources = () => regions.filter(key => media(key) && media(key)?.src !== media("workspace")?.src);
  const description = () => {
    const file = draft();
    if (file) return "localPath" in file ? basename(file.localPath) : file.name + " · " + formatBytes(file.size);
    if (file === null) return tr(workspace() ? "settings.appearance.mediaRestore" : "settings.appearance.mediaPendingClear");
    if (!media()) return tr("settings.appearance.mediaEmpty");
    return tr(media()?.kind === "video" ? "settings.appearance.mediaVideo" : "settings.appearance.mediaImage");
  };
  const pick = async () => {
    if (busy()) return;
    picking.set(true);
    error.set("");
    try {
      const title = props.theme.label + " · " + regionLabel(region());
      const picked = canImportLocalThemeMedia(props.theme)
        ? await pickLocalThemeFile(title, extensions)
        : (await Picker.pickFiles({ multiple: false, filters: [{ name: title, extensions }] }))[0];
      if (!picked) return;
      // A native file dialog may allow files outside the requested filters.
      // Keep those bytes on the controller. The host verifies the actual format.
      draft.set(undefined);
      const local = typeof picked === "string";
      if (!extensions.includes(extensionOf(local ? picked : picked.name)) || (!local && !picked.size)) {
        error.set(tr("settings.appearance.mediaUnsupported"));
        return;
      }
      if (local) {
        draft.set({ localPath: picked });
      } else if (!picked.file || picked.status !== "read") {
        error.set(tr(picked.status === "tooLarge" ? "settings.appearance.mediaPickerLimit" : "settings.appearance.mediaReadFailed"));
      } else {
        draft.set(picked.file);
      }
    } catch (cause) {
      draft.set(undefined);
      error.set(localizeHostError(cause) || tr("settings.appearance.mediaReadFailed"));
    } finally {
      picking.set(false);
    }
  };
  const save = async (value: MediaDraft | Skin["media"]) => {
    if (busy() || value === undefined) return;
    const theme = props.theme;
    const selected = region();
    saving.set(true);
    progress.set(0);
    error.set("");
    try {
      await setCustomThemeMedia(theme, selected, value, progress.set);
      props.onClose();
      pushToast(tr(value ? "settings.appearance.mediaSaved" : "settings.appearance.mediaCleared",
        { name: theme.label, region: regionLabel(selected) }), "success");
    } catch (cause) {
      const message = [tr("settings.appearance.mediaFailed"), localizeHostError(cause)].join(" ").trim();
      if (customThemes()?.includes(theme)) error.set(message);
      else pushToast(message, "error");
    } finally {
      saving.set(false);
    }
  };
  return <ModalDialog open title={tr("settings.appearance.mediaTitle", { name: props.theme.label })}
    size="sm" hideCloseButton={busy()} closeOnEscape={!busy()} closeOnBackdropPress={false}
    onClose={() => { if (!busy()) props.onClose(); }}
    footer={<>
      <Button label={tr("common.cancel")} variant="secondary" testID="appearance-media-cancel"
        disabled={busy()} onPress={props.onClose} />
      <Button label={tr("common.save")} variant="primary" testID="appearance-media-save"
        disabled={busy() || draft() === undefined} loading={saving()} onPress={() => void save(draft())} />
    </>}>
    <View style={{ gap: space.md }}>
      <SegmentedTabs<SkinMediaRegion> fill disabled={busy()} value={region()} size={props.theme.canSetWorkspaceMedia ? "sm" : "md"}
        options={available().map(value => ({ value, label: regionLabel(value), testID: "appearance-media-" + value }))}
        onChange={value => { region.set(value); draft.set(undefined); error.set(""); }} />
      <If when={workspace() && draft() !== null}>
        <Text style={textStyle("body")}>{tr("settings.appearance.mediaWorkspaceHint")}</Text>
      </If>
      <If when={!workspace() && props.theme.canSetWorkspaceMedia && media("workspace")}>
        <InlineBanner tone="info" message={tr("settings.appearance.mediaCovered")} />
      </If>
      <Text style={textStyle("label")}>{description()}</Text>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm }}>
        <Button leadingIcon="image" label={tr("configTransfer.chooseFile")} testID="appearance-media-pick"
          disabled={busy()} loading={picking()} onPress={() => void pick()} />
        <If when={media()}>
          <Button variant="ghost" tone="danger" label={tr("settings.appearance.mediaClear")}
            testID="appearance-media-clear" disabled={busy() || draft() === null}
            onPress={() => { draft.set(null); error.set(""); }} />
        </If>
      </View>
      <If when={workspace() && draft() === undefined && sources().length > 0}>
        <View style={{ gap: space.sm }}>
          <Text style={textStyle("label")}>{tr("settings.appearance.mediaReuseTitle")}</Text>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm }}>
            <Each of={sources()} key={key => key}>
              {source => <Button leadingIcon={media(source())?.kind === "video" ? "play" : "image"}
                label={regionLabel(source())} accessibilityLabel={tr("settings.appearance.mediaReuse", { region: regionLabel(source()) })}
                testID={"appearance-media-reuse-" + source()} disabled={busy()} onPress={() => void save(media(source()))} />}
            </Each>
          </View>
        </View>
      </If>
      <If when={draft() !== null}>
        <Text style={textStyle("caption", { color: palette().textSecondary })}>{tr("settings.appearance.mediaFormats")}</Text>
        <If when={isRemotePeerContext(entryDeviceId())}
          else={<Text style={textStyle("caption", { color: palette().textSecondary })}>{tr("settings.appearance.mediaLocal")}</Text>}>
          <InlineBanner tone="info" message={tr("settings.appearance.mediaRemote", { device: destination() })} />
        </If>
      </If>
      <If when={saving() ? draft() : undefined}>
        {file => <If when={"localPath" in file()} else={
          <View testID="appearance-media-progress" style={{ gap: space.xs }}>
            <Text style={textStyle("caption")}>{formatPercent(progress())}</Text>
            <ProgressBar value={progress() * 100} accessibilityLabel={tr("common.save")} accessibilityValueText={formatPercent(progress())} />
          </View>
        }>
          <Text style={textStyle("caption")}>{tr("settings.appearance.mediaImporting")}</Text>
        </If>}
      </If>
      <If when={error()}>{message => <InlineBanner tone="danger" message={message()} />}</If>
    </View>
  </ModalDialog>;
}
