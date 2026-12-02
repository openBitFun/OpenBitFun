import { expect, test } from "nsh/test";
import { extractVisualizeDirectives } from "../src/ui/markdown";
import { openUiFigureOf } from "../src/visualize/openUiFigure";

test("visualize parser accepts legacy fenced references", () => {
  const uri = "openbitfun://current-session/artifacts/visualizations/v2/commit-history.html";
  const parsed = extractVisualizeDirectives(`Summary\n\n\`\`\`\nvisualize${JSON.stringify({ path: uri, title: "Commit history" })}\n\`\`\``);

  expect(parsed.text).toBe("Summary");
  expect(parsed.figures).toEqual([{
    path: uri,
    slug: "commit-history",
    title: "Commit history",
  }]);
});

test("visualize parser presents legacy v1 artifact paths as canonical v2 paths", () => {
  const parsed = extractVisualizeDirectives(
    `visualize${JSON.stringify({ path: "openbitfun://current-session/artifacts/visualizations/v1/commit-history.html" })}`,
  );

  expect(parsed.figures[0]?.path).toBe("openbitfun://current-session/artifacts/visualizations/v2/commit-history.html");
});

test("visualize native envelope resolves to an OpenUI document", () => {
  const source = `<figure data-openbitfun-visualize><figcaption>Architecture</figcaption><script type="application/json" data-openbitfun-openui>${JSON.stringify({
    kind: "openui-lang",
    content: 'root = Col([Title("Architecture")])',
    values: { selected: "runtime" },
  })}</script></figure>`;

  expect(openUiFigureOf(source)).toEqual({
    kind: "openui-lang",
    content: 'root = Col([Title("Architecture")])',
    title: "Architecture",
    values: { selected: "runtime" },
    streaming: false,
  });
});

test("visualize native envelope accepts a direct OpenUI JSON payload", () => {
  expect(openUiFigureOf(JSON.stringify({ kind: "openui-lang", content: 'root = Text("Ready")' }))).toEqual({
    kind: "openui-lang",
    content: 'root = Text("Ready")',
    title: "",
    values: {},
    streaming: false,
  });
});

test("visualize native envelope leaves arbitrary HTML on the WebView path", () => {
  expect(openUiFigureOf('<div><script>alert("no")</script></div>')).toBe(null);
  expect(openUiFigureOf(JSON.stringify({ kind: "openui-lang", content: "" }))).toBe(null);
});
