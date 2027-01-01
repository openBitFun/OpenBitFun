import { expect, open, test } from "nsh/test";
import { getAppearancePreset, type SkinRegion } from "../src/theme";
import { frameCorner } from "../src/ui/SkinBackdrop";

const scene = "./fixtures/skinBackdrop.tsx";

test("cut controls alone never draw corner marks", async () => {
  const app = await open(scene);
  await app.press("cut");
  expect(app.shows("id:skin-backdrop")).toBe(true);
  expect(app.shows("id:skin-decoration")).toBe(false);
});

test("marked panes only draw the outer corners when docked together", () => {
  const visible = (region: SkinRegion, auxiliary?: "left" | "right" | "bottom", navigation = true) => {
    const frame = { session: true, navigation, auxiliary };
    return ["tl", "tr", "bl", "br"].filter(pos => frameCorner(frame, region, pos[1] === "l", pos[0] === "t"));
  };
  expect(visible("navigation")).toEqual(["tl", "bl"]);
  expect(visible("session")).toEqual(["tr", "br"]);
  expect(visible("session", "right")).toEqual([]);
  expect(visible("auxiliary", "right")).toEqual(["tr", "br"]);
  expect(visible("auxiliary", "left")).toEqual([]);
  expect(visible("auxiliary", "left", false)).toEqual(["tl", "bl"]);
  expect(visible("session", "left")).toEqual(["tr", "br"]);
  expect(visible("session", "bottom")).toEqual(["tr"]);
  expect(visible("auxiliary", "bottom")).toEqual(["br"]);
  expect(visible("session", "bottom", false)).toEqual(["tl", "tr"]);
  // An overlay has no docked side and keeps its own marks.
  expect(visible("auxiliary")).toEqual(["tl", "tr", "bl", "br"]);
});

test("a failed backdrop image leaves the canvas, gradient and decoration in place", async () => {
  const app = await open(scene);
  await app.press("image");
  await app.waitFor("id:skin-image");
  expect(app.viewStyle("id:skin-image")?.opacity).toBe(0.25);
  await app.failImages("https://cdn.example.org/image.png");
  await app.waitFor("id:toast-message");
  expect(app.shows("id:skin-image")).toBe(false);
  expect(app.shows("id:skin-gradient")).toBe(true);
  expect(app.shows("id:skin-decoration")).toBe(true);
  expect(app.viewStyle("id:skin-backdrop")?.backgroundColor).toBe(getAppearancePreset("openbitfun-cyber").palette.canvas + "ff");
  await app.press("video");
  await app.waitFor("id:skin-video");
});

test("wallpaper motion follows the selected skin and lifecycle, thumbnails never mount media", async () => {
  const app = await open(scene);
  await app.waitFor("id:skin-motion-scan");
  await app.press("video");
  await app.waitFor("id:skin-video");
  expect(app.shows("id:skin-image")).toBe(false);
  expect(app.shows("id:skin-motion-particles")).toBe(true);
  await app.setLifecycle("background");
  expect(app.shows("id:skin-motion-particles")).toBe(false);
  await app.setLifecycle("active");
  await app.waitFor("id:skin-motion-particles");
  await app.press("dots");
  expect(app.shows("id:skin-video")).toBe(false);
  expect(app.shows("id:skin-motion-pulse")).toBe(true);
  await app.press("lines");
  expect(app.shows("id:skin-motion-pulse")).toBe(false);
  await app.press("preview");
  expect(app.layout("id:skin-backdrop-preview")?.height).toBe(54);
  expect(app.shows("id:skin-gradient")).toBe(true);
  expect(app.shows("id:skin-image")).toBe(false);
  expect(app.shows("id:skin-motion-scan")).toBe(false);
  await app.press("off");
  expect(app.shows("id:skin-decoration")).toBe(false);
});

test("reduced motion keeps still artwork and patterns while skipping video and effects", async () => {
  const app = await open(scene, { reducedMotion: true });
  await app.press("image");
  await app.waitFor("id:skin-image");
  expect(app.shows("id:skin-motion-scan")).toBe(false);
  await app.press("video");
  expect(app.shows("id:skin-video")).toBe(false);
  expect(app.shows("id:skin-motion-particles")).toBe(false);
  expect(app.shows("id:skin-decoration")).toBe(true);
});
