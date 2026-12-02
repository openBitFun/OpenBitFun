import { expect, open, test } from "nsh/test";
import { extractVisualizeDirectives } from "../src/ui/markdown";
import { readFigure, staticHtmlText } from "../src/visualize/figureSpec";

function openUiFigureOf(source: string) {
  const [figure] = readFigure(source);
  return figure.kind === "openui" ? figure.doc : null;
}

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

test("visualize native envelope recovers arbitrary HTML as native text", () => {
  expect(openUiFigureOf('<div><script>alert("no")</script></div>')).toBe(null);
  expect(openUiFigureOf(JSON.stringify({ kind: "openui-lang", content: "" }))).toBe(null);
});

test("OpenUI script attributes are unordered and other scripts cannot shadow the payload", () => {
  const source = '<FIGURE DATA-OPENBITFUN-VISUALIZE><script type="application/json">{}</script><figcaption>A &amp; B</figcaption>' +
    '<SCRIPT data-openbitfun-openui id="p" TYPE=application/json>{"kind":"openui-lang","content":"root = Title(1)"}</SCRIPT></FIGURE>';
  expect(openUiFigureOf(source)?.title).toBe("A & B");
  expect(openUiFigureOf("<template>" + source + "</template>")).toBe(null);
});

test("unknown and mixed legacy charts keep observations without drawing a different plot", () => {
  const bar = { type: "bar", rows: [{ month: "Jul", prs: 8 }] };
  expect(readFigure(JSON.stringify(bar))[0].kind).toBe("native");
  for (const kind of ["waterfall", "ranking", "horizontalBar", "heatmap", "stackedBar100", "not-a-chart"]) {
    const figure = readFigure(JSON.stringify({ charts: [bar, { ...bar, type: kind }] }))[0];
    expect(figure.kind).toBe("snapshot");
    expect(figure.kind === "snapshot" && figure.text.includes("prs = 8")).toBe(true);
  }
  expect(staticHtmlText('<style>SECRET</style><p>Saved: <b>8</b></p><span hidden>PRIVATE</span><script>run()</script>')).toBe("Saved: 8");
});

test("commit and PR activity mounts a native chart and switches plot type", async () => {
  const app = await open("./fixtures/commitPrFigure.tsx");
  await app.waitFor("label:genui-chart-line");
  expect(app.shows("text:commits")).toBe(true);
  expect(app.shows("text:PRs")).toBe(true);
  await app.press("label:genui-button-Compare bars");
  await app.waitFor("label:genui-chart-bar");
});
