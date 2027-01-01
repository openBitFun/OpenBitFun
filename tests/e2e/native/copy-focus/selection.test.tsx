import { expect, open, test } from "nsh/test";

// Headless NSH defaults to touch input on iOS. Selecting text by mouse
// and using the platform copy shortcut require desktop input.
for (const platform of ["macos", "windows", "linux"] as const) {
  test(`${platform} copy preserves pointer selection and keyboard input modality`, async () => {
    const app = await open("./App.tsx", { platform });
    const text = "Drag across these words to select them";
    await app.waitFor(text);
    await app.drag(text, { x: -40 });
    await app.waitFor("pointer");
    await app.waitFor("Selection active");
    await app.keyboard.press("mod+c");
    expect(app.shows("pointer")).toBe(true);
    expect(app.shows("Selection active")).toBe(true);
    await app.keyboard.press("tab");
    await app.waitFor("keyboard");
    await app.keyboard.press("mod+c");
    expect(app.shows("keyboard")).toBe(true);
  });
}
