import type { GenUIDocument } from "../genui/genuiSource";

const FIGURE_RE = /<figure\b[^>]*data-openbitfun-visualize[^>]*>([\s\S]*?)<\/figure>/i;
const JSON_SCRIPT_RE = /<script\b[^>]*type=["']application\/json["'][^>]*data-openbitfun-openui[^>]*>([\s\S]*?)<\/script>/i;
const CAPTION_RE = /<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/i;

/**
 * Reads the native OpenUI envelope used by visualize artifacts.
 *
 * The artifact remains a replayable HTML fragment so the existing artifact
 * store and URI contract stay stable. Its application/json payload carries
 * OpenUI source, which is evaluated and rendered by NSH components.
 */
export function openUiFigureOf(source: string): GenUIDocument | null {
  const trimmed = source.trim();
  let payload: Record<string, unknown> | null = null;
  let caption = "";

  const figure = trimmed.match(FIGURE_RE);
  if (figure) {
    caption = decodeText(figure[1]?.match(CAPTION_RE)?.[1] ?? "");
    const json = figure[1]?.match(JSON_SCRIPT_RE)?.[1]?.trim();
    if (json) payload = parseRecord(json);
  } else {
    payload = parseRecord(trimmed);
  }

  if (!payload || payload.kind !== "openui-lang" || typeof payload.content !== "string" || !payload.content.trim()) return null;
  const values = payload.values;
  return {
    kind: "openui-lang",
    content: payload.content,
    title: typeof payload.title === "string" ? payload.title : caption,
    values: values && typeof values === "object" && !Array.isArray(values) ? values as Record<string, unknown> : {},
    streaming: false,
  };
}

function parseRecord(value: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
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
