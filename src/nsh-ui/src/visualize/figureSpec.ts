import { parseFragment, type DefaultTreeAdapterTypes as Tree } from "parse5";
import type { GenUIDocument } from "../genui/genuiSource";

export interface FigureSpec {
  caption: string;
  spec: Record<string, unknown>;
}

export type FigureContent =
  | { kind: "openui"; doc: GenUIDocument }
  | { kind: "native"; figure: FigureSpec }
  | { kind: "snapshot"; text: string };

const blockTags = new Set("article aside blockquote br caption dd details div dl dt figcaption figure h1 h2 h3 h4 h5 h6 header li main ol p pre section summary table tr ul".split(" "));
const hiddenTags = new Set(["script", "style", "head", "template", "iframe", "object", "title"]);

/** Recover readable content without handing markup, URLs or scripts to a view. */
function visibleText(nodes: Tree.ChildNode[]): string {
  const pieces: string[] = [];
  const pending: (Tree.ChildNode | string)[] = [...nodes].reverse();
  while (pending.length) {
    const node = pending.pop()!;
    if (typeof node === "string") { pieces.push(node); continue; }
    if ("value" in node) { pieces.push(node.value.replace(/\s+/g, " ")); continue; }
    if (!("tagName" in node) || hiddenTags.has(node.tagName) || node.attrs.some(attr => attr.name === "hidden" ||
      (attr.name === "aria-hidden" && attr.value === "true") || (attr.name === "style" && /(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(attr.value)))) continue;
    const separator = blockTags.has(node.tagName) ? "\n" : ["td", "th"].includes(node.tagName) ? "  " : "";
    if (separator) { pieces.push(separator); pending.push(separator); }
    if (node.tagName === "img") pieces.push(node.attrs.find(attr => attr.name === "alt")?.value ?? "");
    for (let i = node.childNodes.length - 1; i >= 0; i--) pending.push(node.childNodes[i]);
  }
  return pieces.join("").split("\n").map(line => line.trim()).filter(Boolean).join("\n");
}

export function staticHtmlText(source: string): string {
  return visibleText(parseFragment(source).childNodes);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function jsonRecord(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (record(value)) return value;
  } catch { /* Older figures may contain arbitrary markup. */ }
  return undefined;
}

const chartKinds = new Set(["bar", "line", "pie", "donut", "funnel"]);

function supportedChart(value: unknown): boolean {
  if (!record(value)) return false;
  const chart = record(value.spec) ? value.spec : value;
  return chartKinds.has(String(chart.type ?? value.kind)) && Array.isArray(value.rows) && !value.filterColumn && !chart.stacked;
}

function describe(value: unknown): string {
  if (value == null) return "";
  if (Array.isArray(value)) return value.map(describe).filter(Boolean).join(" · ");
  if (record(value)) return Object.entries(value).map(([key, item]) => key + " = " + describe(item)).join(" · ");
  return String(value);
}

/** A saved chart may still have labels and observations even without an equivalent native plot. */
export function observationText(spec: Record<string, unknown>): string {
  const values = [spec.title, spec.description, spec.summary, spec.columns];
  for (const field of ["rows", "data", "places", "nodes", "links", "spans", "frames", "events"]) {
    if (Array.isArray(spec[field])) values.push(...spec[field]);
  }
  return values.map(describe).filter(Boolean).join("\n");
}

function declaration(spec: Record<string, unknown>, caption: string): FigureContent {
  if (spec.kind === "openui-lang" && typeof spec.content === "string" && spec.content.trim()) {
    return { kind: "openui", doc: { kind: "openui-lang", content: spec.content, title: typeof spec.title === "string" ? spec.title : caption,
      values: record(spec.values) ? spec.values : {}, streaming: false } };
  }
  const charts = Array.isArray(spec.charts) ? spec.charts : [spec];
  const supported = Array.isArray(spec.charts) ? charts.length > 0 && charts.every(supportedChart)
    : ["table", "tabs", "layers", "calendar"].includes(String(spec.kind)) || supportedChart(spec);
  if (supported) return { kind: "native", figure: { caption, spec } };
  const text = [caption, observationText(spec), ...(Array.isArray(spec.charts) ? spec.charts.filter(record).map(observationText) : [])];
  return { kind: "snapshot", text: text.filter(Boolean).join("\n") };
}

/** Parse once per sealed revision. Only direct JSON children declare a figure. */
export function readFigure(source: string): FigureContent[] {
  const direct = source.trimStart().startsWith("{") && jsonRecord(source);
  if (direct) return [declaration(direct, "")];
  const nodes = parseFragment(source).childNodes;
  const parts: FigureContent[] = [];
  for (const node of nodes) {
    if ("tagName" in node && node.tagName === "figure" && node.attrs.some(attr => attr.name === "data-openbitfun-visualize")) {
      const children = node.childNodes.filter((child): child is Tree.Element => "tagName" in child);
      const scripts = children.filter(child => child.tagName === "script" && child.attrs.some(attr => attr.name === "type" && attr.value.trim().toLowerCase() === "application/json"));
      const script = scripts.find(child => child.attrs.some(attr => attr.name === "data-openbitfun-openui")) ?? scripts[0];
      const payload = script && jsonRecord(script.childNodes.map(child => "value" in child ? child.value : "").join(""));
      if (payload) {
        const caption = children.find(child => child.tagName === "figcaption");
        parts.push(declaration(payload, caption ? visibleText(caption.childNodes) : ""));
        continue;
      }
    }
    const text = visibleText([node]);
    if (text) parts.push({ kind: "snapshot", text });
  }
  return parts.length ? parts : [{ kind: "snapshot", text: "" }];
}
