import { expect, open, test } from "nsh/test";
import { createBrowserShell } from "../src/browserShell";
import { installWindowShell } from "../src/bridge";
import { isLocalAttachmentPathAllowed } from "../src/attachmentStore";
import { currentLocale, localizeHostError, tr } from "../src/i18n";
import { hasEscapeDismiss, hasOccludingOverlay, registerEscapeDismiss } from "../src/ui/overlays";
import { createBackend } from "./support";

test("zh-CN and zh-TW keep common.more as 更多 while heatmap legend uses activityMore", () => {
  const prev = currentLocale();
  try {
    currentLocale.set("zh-CN");
    expect(tr("common.more")).toBe("更多");
    expect(tr("settings.usage.activityMore")).toBe("多");
    expect(tr("settings.usage.activityLess")).toBe("少");
    expect(localizeHostError("[dispatch_job_not_found]")).toBe(tr("deviceJobs.jobNotFound"));
    expect(localizeHostError("No Git remotes were found")).toBe(tr("git.pr.noRemotes"));

    currentLocale.set("zh-TW");
    expect(tr("common.more")).toBe("更多");
    expect(tr("settings.usage.activityMore")).toBe("多");
    expect(localizeHostError("[dispatch_job_not_found]")).toBe(tr("deviceJobs.jobNotFound"));
    expect(localizeHostError("No Git remotes were found")).toBe(tr("git.pr.noRemotes"));
  } finally {
    currentLocale.set(prev);
  }
});

test("registerEscapeDismiss tracks occluding vs non-occluding layers accurately", () => {
  expect(hasEscapeDismiss()).toBe(false);
  expect(hasOccludingOverlay()).toBe(false);

  const stopInline = registerEscapeDismiss(() => {}, { occludesNativeSurface: false });
  expect(hasEscapeDismiss()).toBe(true);
  expect(hasOccludingOverlay()).toBe(false);

  const stopModal = registerEscapeDismiss(() => {});
  expect(hasEscapeDismiss()).toBe(true);
  expect(hasOccludingOverlay()).toBe(true);

  stopModal();
  expect(hasEscapeDismiss()).toBe(true);
  expect(hasOccludingOverlay()).toBe(false);

  stopInline();
  expect(hasEscapeDismiss()).toBe(false);
  expect(hasOccludingOverlay()).toBe(false);
});

test("sidebar session row clears active selection when navigating to Overview or Library", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { width: 1280, height: 840, host: { handlers: backend.handlers } });
  const row = "id:sidebar-session-session-1 >> nth=0";
  await app.waitFor(row);
  await app.press(row);
  await app.waitUntil(() => app.accessibility(row)?.selected === true);

  await app.press("nav-library");
  await app.waitFor("library-tab-assistants");
  expect(app.accessibility(row)?.selected).toBe(false);
});

test("browserShell disallows backend-local attachment paths even without controllerPort", () => {
  installWindowShell(createBrowserShell());
  expect(isLocalAttachmentPathAllowed()).toBe(false);
});

test("bottom-left account menu dismisses when opening or leaving Settings, using shortcuts, or toggling the sidebar", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { width: 1280, height: 840, platform: "macos", host: { handlers: backend.handlers } });
  await app.waitFor("label:account-row");

  // Clicking the account row toggles the popup open and closed.
  await app.press("label:account-row");
  await app.waitFor("id:dropdown-menu-surface");
  await app.press("label:account-row");
  await app.waitFor("id:dropdown-menu-surface", { state: "gone" });

  // Clicking Settings while the account menu is open closes the menu and opens Settings.
  await app.press("label:account-row");
  await app.waitFor("id:dropdown-menu-surface");
  await app.press("id:nav-settings-button");
  await app.waitFor("settings-scope-list");
  await app.waitFor("id:dropdown-menu-surface", { state: "gone" });

  // Clicking Settings again from Settings closes the menu and navigates back.
  await app.press("label:account-row");
  await app.waitFor("id:dropdown-menu-surface");
  await app.press("id:nav-settings-button");
  await app.waitFor("settings-scope-list", { state: "gone" });
  await app.waitFor("id:dropdown-menu-surface", { state: "gone" });

  // Keyboard shortcut to Settings also dismisses the open menu.
  await app.press("label:account-row");
  await app.waitFor("id:dropdown-menu-surface");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-scope-list");
  await app.waitFor("id:dropdown-menu-surface", { state: "gone" });

  // Hiding and reopening the sidebar must not resurrect an open account menu.
  await app.press("label:account-row");
  await app.waitFor("id:dropdown-menu-surface");
  await app.keyboard.press("mod+b");
  await app.waitFor("id:docked-sidebar", { state: "gone" });
  await app.waitFor("id:dropdown-menu-surface", { state: "gone" });
  await app.keyboard.press("mod+b");
  await app.waitFor("label:account-row");
  expect(app.shows("id:dropdown-menu-surface")).toBe(false);

  // Overlay drawer width: clicking Settings closes both the popup menu and the drawer.
  await app.press("id:nav-settings-button");
  await app.waitFor("settings-scope-list", { state: "gone" });
  await app.setViewport(840, 840);
  await app.waitFor("toggle-drawer");
  await app.press("toggle-drawer");
  await app.waitFor("label:overlay-sidebar");
  await app.press("label:account-row");
  await app.waitFor("id:dropdown-menu-surface");
  await app.press("id:nav-settings-button");
  await app.waitFor("id:dropdown-menu-surface", { state: "gone" });
  await app.waitFor("label:overlay-sidebar", { state: "gone" });
  await app.waitFor("nav-settings-page-general");
});
