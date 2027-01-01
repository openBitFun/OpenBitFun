import { expect, open, test, type App, type ViewLayout } from "nsh/test";

const fixture = "./fixtures/menuSizingApp.tsx";

// A native frame can expose the new row before its menu reports layout.
async function menuBounds(app: App): Promise<ViewLayout> {
  let bounds: ViewLayout | null;
  await app.waitUntil(() => {
    bounds = app.layout("role:menu");
    return bounds !== null;
  });
  return bounds!;
}

test("action menus fit the widest label including its icon and padding", async () => {
  const app = await open(fixture, { width: 800, height: 600, platform: "macos" });
  await app.press("short");
  await app.waitFor("role:menuitem[删除]");
  const short = (await menuBounds(app)).width;
  const shortText = app.layout("id:short-text")!.width;
  expect(short - shortText).toBeGreaterThanOrEqual(48);
  expect(short - shortText).toBeLessThan(75);
  expect(app.layout("role:menuitem[删除]")!.width).toBe(app.layout("role:menuitem[从文件添加图片]")!.width);

  await app.press("role:menuitem[从文件添加图片]");
  await app.press("context");
  await app.waitFor("role:menuitem[Add a reference from workspace]");
  const long = (await menuBounds(app)).width;
  const longText = app.layout("id:long-text")!.width;
  expect(Math.abs((long - short) - (longText - shortText))).toBeLessThan(3);

  await app.press("role:menuitem[Add a reference from workspace]");
  await app.press("id:select");
  await app.waitFor("role:option[从文件添加图片]");
  const option = app.layout("role:option[从文件添加图片]")!.width;
  expect(option).toBeGreaterThan(shortText);
  expect(option).toBeLessThan(shortText + 55);
});

test("a menu with a long label stays inside a narrow window", async () => {
  const app = await open(fixture, { width: 210, height: 600, platform: "macos" });
  await app.press("context");
  await app.waitFor("role:menuitem[Add a reference from workspace]");
  const menu = await menuBounds(app);
  expect(menu.width).toBeGreaterThan(150);
  expect(menu.x).toBeGreaterThanOrEqual(8);
  expect(menu.x + menu.width).toBeLessThanOrEqual(202);
  await app.press("role:menuitem[删除]");
  await app.waitFor("remove-confirm");
  expect(await menuBounds(app)).toEqual(menu);
  await app.press("remove-cancel");
  await app.waitFor("role:menuitem[删除]");
  expect(await menuBounds(app)).toEqual(menu);
});

test("a short menu fits both confirmation labels without resizing or exposing hidden actions", async () => {
  const app = await open(fixture, { width: 800, height: 600, platform: "macos" });
  await app.press("confirm");
  await app.waitFor("role:menuitem[删除]");
  const menu = await menuBounds(app);
  expect(app.shows("remove-confirm")).toBe(false);
  await app.press("role:menuitem[删除]");
  await app.waitFor("remove-confirm");
  expect(await menuBounds(app)).toEqual(menu);
  expect(app.shows("role:menuitem[删除]")).toBe(false);
  const confirm = app.layout("remove-confirm")!;
  const label = app.layout("id:confirm-text")!;
  expect(confirm.width).toBeGreaterThanOrEqual(label.width);
  expect(app.layout("remove-cancel")!.width).toBeLessThan(confirm.width);
  // Enter must activate Cancel, including when the buttons were laid out before the press.
  await app.keyboard.press("enter");
  await app.waitFor("role:menuitem[删除]");
  expect(await menuBounds(app)).toEqual(menu);
  expect(app.shows("text:Removed")).toBe(false);
});

test("rows without icons align their labels with icon-bearing siblings", async () => {
  const app = await open(fixture, { width: 800, height: 600, platform: "macos" });
  await app.press("mixed");
  await app.waitFor("复制");
  const withIcon = app.layout("复制")!;
  const withoutIcon = app.layout("无图标项")!;
  expect(Math.abs(withIcon.x - withoutIcon.x)).toBeLessThanOrEqual(0.5);
});
