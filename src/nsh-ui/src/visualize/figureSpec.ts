export interface FigureSpec {
  caption: string;
  spec: Record<string, unknown>;
}

const FIGURE_RE = /<figure\b[^>]*data-openbitfun-visualize[^>]*>([\s\S]*?)<\/figure>/gi;
const JSON_RE = /<script\b[^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/i;
const CAPTION_RE = /<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/i;

/** Reads the stable JSON contract embedded in a visualize artifact. */
export function figureSpecsOf(source: string): FigureSpec[] | null {
  const specs: FigureSpec[] = [];
  for (const match of source.matchAll(FIGURE_RE)) {
    const body = match[1] ?? "";
    const json = body.match(JSON_RE)?.[1]?.trim();
    if (!json) return null;
    try {
      const parsed: unknown = JSON.parse(json);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const spec = parsed as Record<string, unknown>;
      if (typeof spec.kind !== "string" && !Array.isArray(spec.charts) && typeof spec.type !== "string") return null;
      const caption = decodeText(body.match(CAPTION_RE)?.[1] ?? "");
      specs.push({ caption, spec });
    } catch {
      return null;
    }
  }
  if (specs.length) {
    const remainder = source.replace(FIGURE_RE, "").replace(/<!--[\s\S]*?-->/g, "").trim();
    return remainder ? null : specs;
  }
  try {
    const parsed: unknown = JSON.parse(source);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return [{ caption: "", spec: parsed as Record<string, unknown> }];
    }
  } catch {
    // A free-form HTML artifact belongs in the WebView fallback.
  }
  return null;
}

function decodeText(value: string): string {
  return value
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

const NATIVE_KINDS = new Set([
  "line",
  "area",
  "bar",
  "horizontalBar",
  "stackedBar",
  "stackedBar100",
  "horizontalStackedBar",
  "horizontalStackedBar100",
  "sparkline",
  "ranking",
  "leaderboard",
  "rankedList",
  "pie",
  "donut",
  "funnel",
  "histogram",
  "waterfall",
  "heatmap",
  "scatter",
  "box-plot",
  "boxPlot",
  "sankey",
  "simulation",
  "table",
  "calendar",
  "tabs",
  "layers",
  "request-waterfall",
  "flame-chart",
  "stack-trace",
]);

function chartKinds(spec: Record<string, unknown>): string[] {
  const charts = Array.isArray(spec.charts) ? spec.charts : [spec];
  return charts.flatMap(chart => {
    if (!chart || typeof chart !== "object") return [];
    const record = chart as Record<string, unknown>;
    const chartSpec = record.spec && typeof record.spec === "object" ? (record.spec as Record<string, unknown>) : record;
    const type = chartSpec.type ?? record.kind;
    return typeof type === "string" ? [type] : [];
  });
}

/** Returns true only when every declared figure can be rendered without a WebView. */
export function isNativeFigureSource(source: string): boolean {
  const specs = figureSpecsOf(source);
  if (!specs) return false;
  return specs.every(({ spec }) => {
    const kinds = spec.kind ? [String(spec.kind)] : chartKinds(spec);
    return kinds.length > 0 && kinds.every(kind => NATIVE_KINDS.has(kind));
  });
}
