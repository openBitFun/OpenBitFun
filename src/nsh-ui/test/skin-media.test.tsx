import { expect, open, test } from "nsh/test";
import type { CustomTheme } from "../src/theme";
import { createBackend } from "./support";

const chunk = 384 * 1024;
const end = 160 * chunk;
const message = (offset: number) => ({ ok: true, value: {
  mime: "video/mp4", totalBytes: end, contentBase64: btoa("abc"),
  nextOffset: offset + chunk === end ? null : offset + chunk,
} });

async function readers(reply: (offset: number) => unknown = message) {
  const { handlers } = createBackend();
  const invoke = handlers["openbitfun.invoke"];
  const offsets: number[] = [];
  handlers["openbitfun.invoke"] = data => {
    const { action, request } = data as { action: string; request: { offset: number } };
    if (action !== "theme_media_transfer") return invoke(data);
    offsets.push(request.offset);
    return reply(request.offset);
  };
  const app = await open("./fixtures/skinReaders.tsx", { platform: "ios", host: { handlers } });
  return { app, offsets };
}

test("a stalled pane keeps only a small window and can read evicted offsets again", async () => {
  const { app, offsets } = await readers();
  await app.press("Finish first");
  await app.waitFor("first done");
  expect(offsets.length).toBe(end / chunk);
  await app.press("Inspect");
  await app.waitFor("2 readers 4 retained");
  await app.press("Next second");
  await app.waitFor("second " + chunk);
  expect(offsets.at(-1)).toBe(0);
  await app.press("Close second");
  await app.press("Inspect");
  await app.waitFor("1 readers 0 retained");
  await app.press("Close first");
  await app.press("Inspect");
  await app.waitFor("released");
});

test("concurrent panes share one read and a single reader releases each consumed chunk", async () => {
  const { app, offsets } = await readers();
  await app.press("Next both");
  await app.waitFor("first " + chunk);
  await app.waitFor("second " + chunk);
  expect(offsets).toEqual([0]);
  await app.press("Close first");
  await app.press("Next second");
  await app.waitFor("second " + 2 * chunk);
  await app.press("Inspect");
  await app.waitFor("1 readers 0 retained");
  expect(offsets).toEqual([0, chunk]);
});

test("an invalid slice is dropped, allowing a second reader to retry", async () => {
  let fail = true;
  const { app, offsets } = await readers(offset => fail
    ? { ok: true, value: { ...message(offset).value, nextOffset: offset } } : message(offset));
  await app.press("Next first");
  await app.waitFor("first error");
  await app.press("Inspect");
  await app.waitFor("2 readers 0 retained");
  fail = false;
  await app.press("Next second");
  await app.waitFor("second " + chunk);
  expect(offsets).toEqual([0, 0]);
});

test("saving an unchanged digest retries missing media once without reloading healthy panes", async () => {
  const image = { kind: "image" as const, src: "skin-image:" + "a".repeat(64) };
  const video = { kind: "video" as const, src: "skin-video:" + "b".repeat(64) };
  const surface = { mediaOpacity: 20, patternOpacity: 8, spacing: 24, media: image };
  const theme: CustomTheme = { id: "custom-repair", label: "Repair", isLight: false, palette: {}, skin: {
    ...surface, navigation: { ...surface, isLight: false, palette: {} },
    auxiliary: { ...surface, isLight: false, palette: {}, media: video },
  } };
  const { handlers } = createBackend({ configs: { appearance: { selection: theme.id, custom_themes: [theme] } } });
  const invoke = handlers["openbitfun.invoke"];
  const reads: string[] = [];
  let missing = true;
  handlers["openbitfun.invoke"] = data => {
    const { action, request } = data as { action: string; request: { path?: string } };
    if (action === "theme_media_transfer") {
      reads.push("video");
      return { ok: true, value: { ...message(0).value, nextOffset: missing ? 0 : null } };
    }
    if (action === "get_config" && request.path?.startsWith("appearance.skin_image.")) {
      reads.push("image");
      return { ok: true, value: missing ? null : "data:image/png;base64," + btoa("abc") };
    }
    return invoke(data);
  };
  const app = await open("./fixtures/skinRegions.tsx", { platform: "web", host: { handlers } });
  await app.waitUntil(() => reads.length === 2);
  await app.press("Reload");
  expect(app.shows("id:skin-video-auxiliary")).toBe(false);
  expect(app.shows("id:skin-image")).toBe(false);
  missing = false;
  await app.press("Media saved");
  await app.waitFor("id:skin-image");
  await app.waitFor("id:skin-image-navigation");
  await app.waitFor("id:skin-video-auxiliary");
  await app.press("Media saved");
  await app.press("Reload");
  expect(reads.sort()).toEqual(["image", "image", "video", "video"]);
});

test("desktop Save reopens a missing wallpaper with the same ID and releases the repaired lease", async () => {
  const media = { kind: "video" as const, src: "skin-video:" + "e".repeat(64) };
  const theme: CustomTheme = {
    id: "custom-restore", label: "Restore", palette: {}, isLight: false,
    canImportLocalMedia: true, canSetWorkspaceMedia: true, canSetMedia: true,
    skin: { mediaOpacity: 20, patternOpacity: 8, spacing: 24, workspaceMedia: media },
  };
  const { handlers } = createBackend({ configs: { appearance: { selection: theme.id, custom_themes: [theme] } } });
  const calls: string[] = [];
  const url = "http://127.0.0.1:9911/synthetic/asset.mp4";
  const app = await open("./fixtures/nativeApp.tsx", {
    width: 1440, height: 900, platform: "macos", host: { handlers: {
      "openbitfun.wireReady": () => JSON.stringify({ version: "9.8.7", platform: "macos", dataDir: null }),
      "openbitfun.wirePickFileDialog": () => JSON.stringify("/synthetic/restore.mp4"),
      "openbitfun.wireInvoke": async (data: unknown) => {
        const { command, argsJson } = data as { command: string; argsJson: string };
        const args = JSON.parse(argsJson);
        if (command === "theme_media_local") {
          calls.push(args.request.action);
          if (calls.length === 1) throw new Error("Missing local file");
          return JSON.stringify(args.request.action === "import" ? media : url);
        }
        if (command === "product_control_invoke" && args.request.optionId === "theme-media") {
          calls.push("save");
          return JSON.stringify({ configured: true, effectiveValue: { id: theme.id, themeId: theme.id } });
        }
        const result = await handlers["openbitfun.invoke"]({ action: command, ...args }) as {
          ok: boolean; value?: unknown; error?: string;
        };
        if (!result.ok) throw new Error(result.error);
        return JSON.stringify(result.value ?? null);
      },
    } },
  });
  await app.press("nav-settings-button");
  await app.press("nav-settings-page-appearance");
  expect(calls).toEqual(["open"]);
  expect(app.shows("id:skin-video-workspace")).toBe(false);
  await app.press("id:appearance-media-" + theme.id);
  await app.press("id:appearance-media-pick");
  await app.press("id:appearance-media-save");
  await app.waitFor("id:skin-video-workspace");
  await app.press("id:appearance-builtin-theme-select");
  await app.press("appearance-theme-openbitfun-dark");
  await app.waitUntil(() => calls.includes("release"));
  expect(calls).toEqual(["open", "import", "save", "open", "release"]);
});
