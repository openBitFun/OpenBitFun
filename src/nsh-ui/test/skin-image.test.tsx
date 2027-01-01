import { expect, open, test, type App } from "nsh/test";
import type { CustomTheme } from "../src/theme";
import { createBackend } from "./support";

const src = "skin-image:" + "f".repeat(64);
const surface = { spacing: 24, patternOpacity: 6, mediaOpacity: 40, media: { kind: "image" as const, src } };
const theme: CustomTheme = {
  id: "custom-scenery", label: "Scenery", palette: {}, isLight: false, canImportLocalMedia: true,
  skin: { ...surface, navigation: { ...surface, isLight: false, palette: {} } },
};
const nativeLimit = 64 * 1024 * 1024;

function renderer(app: App, id: string) {
  const nodes = app.layoutTree();
  while (nodes.length) {
    const node = nodes.pop()!;
    if (node.testID === id) return node.type;
    nodes.push(...node.children);
  }
}

function remote(totalBytes: number) {
  const backend = createBackend({ configs: { appearance: { selection: theme.id, custom_themes: [theme] } } });
  const invoke = backend.handlers["openbitfun.invoke"];
  const reads: unknown[] = [];
  backend.handlers["openbitfun.invoke"] = data => {
    const { action, request } = data as { action: string; request: { path?: string; offset: number } };
    if (action === "theme_media_transfer") {
      reads.push(request);
      return { ok: true, value: {
        mime: "image/webp", contentBase64: btoa("abc"), nextOffset: request.offset ? null : 3, totalBytes,
      } };
    }
    if (action === "theme_media_local" || request?.path?.startsWith("appearance.skin_image.")) reads.push(action);
    return invoke(data);
  };
  return { host: { handlers: backend.handlers }, reads };
}

for (const platform of ["web", "ios"] as const) {
  test(`a remote ${platform} client shares one chunked image transfer across both panes`, async () => {
    const { host, reads } = remote(6);
    const app = await open("./fixtures/skinRegions.tsx", { platform, host });
    await app.waitFor("id:skin-image");
    await app.waitFor("id:skin-image-navigation");
    expect(renderer(app, "skin-image")).toBe("image");
    expect(renderer(app, "skin-image-navigation")).toBe("image");
    await app.press("Toggle navigation");
    await app.press("Toggle navigation");
    await app.waitFor("id:skin-image-navigation");
    expect(reads).toEqual([{ action: "read", src, offset: 0 }, { action: "read", src, offset: 3 }]);
  });
}

test("large remote images wait for the native web engine to consume the first slice", async () => {
  const { host, reads } = remote(nativeLimit + 1);
  const app = await open("./fixtures/skinRegions.tsx", { platform: "ios", host });
  await app.waitFor("id:skin-image");
  await app.waitFor("id:skin-image-navigation");
  expect(renderer(app, "skin-image")).toBe("webView");
  expect(renderer(app, "skin-image-navigation")).toBe("webView");
  expect(reads).toEqual([{ action: "read", src, offset: 0 }]);
});

test("oversized desktop images stream through one lease without retrying the native decoder", async () => {
  const backend = createBackend({ configs: { appearance: { selection: theme.id, custom_themes: [theme] } } });
  const requests: unknown[] = [];
  const url = "http://127.0.0.1:9911/test-token/large/asset.png";
  const app = await open("./fixtures/nativeApp.tsx", { platform: "macos", width: 1350, height: 780, host: { handlers: {
    "openbitfun.wireReady": () => JSON.stringify({ version: "9.8.7", platform: "macos", dataDir: null }),
    "openbitfun.wireInvoke": async (data: unknown) => {
      const { command, argsJson } = data as { command: string; argsJson: string };
      const args = JSON.parse(argsJson);
      if (command === "theme_media_local") {
        requests.push(args.request);
        return JSON.stringify(args.request.action === "open" ? url : null);
      }
      const result = await backend.handlers["openbitfun.invoke"]({ action: command, ...args }) as {
        ok: boolean; value?: unknown; error?: string;
      };
      if (!result.ok) throw new Error(result.error);
      return JSON.stringify(result.value ?? null);
    },
  } } });
  await app.waitFor("id:skin-image");
  await app.waitFor("id:skin-image-navigation");
  expect(renderer(app, "skin-image")).toBe("webView");
  expect(renderer(app, "skin-image-navigation")).toBe("webView");
  expect(requests).toEqual([{ action: "open", src }]);
  await app.press("nav-settings-button");
  await app.press("nav-settings-page-appearance");
  await app.press("id:appearance-builtin-theme-select");
  await app.press("appearance-theme-openbitfun-dark");
  await app.waitUntil(() => requests.length > 1);
  expect(requests).toEqual([{ action: "open", src }, { action: "release", url }]);
});
