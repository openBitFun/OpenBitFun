// Inside the browser's sandboxed WebView. The page supplies data and the
// bundled renderer as separate elements so it needs no inline JavaScript.
(() => {
  const output = document.getElementById("openbitfun-document-renderer");
  const post = data => window.nsh?.postMessage(data);
  const height = () => Math.ceil(output.getBoundingClientRect().height);

  // Mirrors `normalizeTexForKatex` in src/ui/markdown.ts (issue #4279): a
  // plain JS asset cannot import the TS module, so the same normalization is
  // kept here. A standalone `\=` (unescaped, not followed by a letter or `{`,
  // not inside a `{...}` group such as `\text{...}`) becomes `=` because
  // KaTeX 0.16 throws "Expected group as argument to '\='"; `\\` newlines and
  // `\=o`-style accents stay untouched. Keep the two copies behaviorally
  // identical.
  function normalizeTexForKatex(tex) {
    let result = "";
    let index = 0;
    let groupDepth = 0;
    while (index < tex.length) {
      const char = tex.charAt(index);
      if (char === "{") {
        groupDepth += 1;
        result += char;
        index += 1;
        continue;
      }
      if (char === "}") {
        if (groupDepth > 0) groupDepth -= 1;
        result += char;
        index += 1;
        continue;
      }
      if (char !== "\\") {
        result += char;
        index += 1;
        continue;
      }
      let backslashes = 0;
      while (index + backslashes < tex.length && tex.charAt(index + backslashes) === "\\") backslashes += 1;
      const equalsAt = index + backslashes;
      const next = equalsAt + 1 < tex.length ? tex.charAt(equalsAt + 1) : "";
      if (
        backslashes % 2 === 1 &&
        tex.charAt(equalsAt) === "=" &&
        groupDepth === 0 &&
        (next === "" || (next !== "{" && !/[A-Za-z]/.test(next)))
      ) {
        result += "=";
        index = equalsAt + 1;
        continue;
      }
      result += tex.slice(index, equalsAt);
      index = equalsAt;
    }
    return result;
  }

  async function draw() {
    const { kind, source, config } = JSON.parse(output.dataset.diagram);
    if (kind === "math") {
      window.katex.render(normalizeTexForKatex(source), output, { displayMode: true, throwOnError: true });
    } else {
      window.mermaid.initialize(config);
      const { svg } = await window.mermaid.render("d", source);
      output.innerHTML = svg;
      post(`svg:${height()}:${svg}`);
    }
    post(`h:${height()}`);
  }

  void draw().catch(() => post("error"));
})();