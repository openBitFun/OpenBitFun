type HtmlNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HtmlNode[];
};

const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

/**
 * GitHub-style heading slug: lowercase, drop punctuation and symbols
 * (letters, numbers, `-`, `_`, and spaces stay; CJK is preserved), and
 * turn each remaining space into `-`. Mirrors the github-slugger rules
 * without adding a dependency.
 */
export function githubStyleHeadingSlug(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\p{M}\-_ ]+/gu, '')
    .replace(/ /g, '-');
}

function collectText(node: HtmlNode): string {
  if (node.type === 'text') return node.value ?? '';
  return (node.children ?? []).map(collectText).join('');
}

/**
 * Give Markdown-syntax headings GitHub-compatible anchor ids so in-document
 * `[text](#heading)` links can resolve with `getElementById`. Nodes that
 * already carry an id (raw HTML headings, footnote user-content ids) keep it.
 * Run before rehype-sanitize: the sanitizer keeps `id` (defaultSchema `*`
 * list) but namespaces it with its `user-content-` clobber prefix, which the
 * anchor click handler resolves as a fallback.
 */
export function rehypeHeadingAnchorIds() {
  return (tree: HtmlNode) => {
    const slugCounts = new Map<string, number>();
    const uniqueSlug = (base: string) => {
      const count = slugCounts.get(base) ?? 0;
      slugCounts.set(base, count + 1);
      return count === 0 ? base : `${base}-${count}`;
    };

    const walk = (node: HtmlNode) => {
      if (node.type === 'element' && node.tagName && HEADING_TAGS.has(node.tagName)) {
        const existing = node.properties?.id;
        if (typeof existing !== 'string' || !existing) {
          const slug = githubStyleHeadingSlug(collectText(node));
          if (slug) {
            node.properties ??= {};
            node.properties.id = uniqueSlug(slug);
          }
        }
      }
      node.children?.forEach(walk);
    };
    walk(tree);
  };
}