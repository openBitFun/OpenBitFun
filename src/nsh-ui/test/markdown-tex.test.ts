// `normalizeTexForKatex` rewrites standalone `\=` accents into plain `=` so
// display math with ggml-style formulas renders instead of falling back to the
// source box (issue #4279). Mirrored in `assets/document-renderer.js`; the
// mirror-parity test below holds the two implementations to one output.
import { expect, test } from "nsh/test";
import { normalizeTexForKatex } from "../src/ui/markdown";
// The island asset cannot import the TS module, so it mirrors the helper and
// exports it (the island loads it with `<script type="module">`, where the
// export is valid); `nsh test` compiles the asset into a module, so the
// parity test below can import that copy directly.
// @ts-expect-error the plain-JS island asset carries no declaration file
import { normalizeTexForKatex as normalizeTexForKatexIsland } from "../assets/document-renderer.js";

// The ggml README shape: a matrix product whose standalone `\=` sits on its
// own line between the two bmatrix environments.
const GGML_LIKE = [
  "\\begin{bmatrix}",
  "2 & 8 \\\\",
  "\\end{bmatrix}",
  "\\=",
  "\\begin{bmatrix}",
  "3 & 1 \\\\",
  "\\end{bmatrix}",
].join("\n");

// The corpus both the TS helper and the mirrored JS copy are held to: the
// replacement cases, the preservation cases, and the unpinned edge forms the
// reviewer asked to record.
const PARITY_CORPUS: string[] = [
  "a \\= b", GGML_LIKE, "\\=", "a \=", "x\\=y", "a \\=o b", "\\={x}", "\\=O",
  "a \\\\= b", "\\\\", "\\\\ \\= b", "\\\\=", "\\\\\\=",
  "x \\text{\\= not here}", "\\text{\\= x} \\= y",
  "e^{i\\pi} + 1 = 0", "a \\approx b \\neq c", "\\begin{bmatrix}2 & 8 \\\\ 3 & 1\\end{bmatrix}",
  "\\hat{\\imath}\\,\\!q_{i}", "",
  // Unpinned edge forms (recording intended behavior; both copies must agree).
  "\\{\\=\\}", "a \\= } b", "x_{\\=}", "\\\\\\=", "a \\=\r\n\\= b", "x \\= y \\= z", "\\{", "}", "{}",
];

test("a standalone equals accent becomes a plain equals sign", () => {
  expect(normalizeTexForKatex("a \\= b")).toBe("a = b");
  expect(normalizeTexForKatex(GGML_LIKE)).toBe(GGML_LIKE.replace("\\=\n", "=\n"));
  expect(normalizeTexForKatex("\\=")).toBe("=");
  expect(normalizeTexForKatex("a \\=")).toBe("a =");
});

test("a letter after the equals sign is a legal accent argument, kept as-is", () => {
  // `x\=y` is `\=` with argument `y`, not a standalone accent.
  expect(normalizeTexForKatex("x\\=y")).toBe("x\\=y");
});

test("accents with a legal argument keep their argument", () => {
  expect(normalizeTexForKatex("a \\=o b")).toBe("a \\=o b");
  expect(normalizeTexForKatex("\\={x}")).toBe("\\={x}");
  expect(normalizeTexForKatex("\\=O")).toBe("\\=O");
});

test("the newline command plus equals is untouched", () => {
  expect(normalizeTexForKatex("a \\\\= b")).toBe("a \\\\= b");
  expect(normalizeTexForKatex("\\\\")).toBe("\\\\");
});

test("an escaped newline followed by a standalone accent replaces only the accent", () => {
  // Tex `\\` + `\=` + ` b`: the `\\` newline command stays, the standalone
  // `\=` becomes `=`.
  expect(normalizeTexForKatex("\\\\ \\= b")).toBe("\\\\ = b");
  // Tex `\\=` (escaped `\\` then `=`): untouched.
  expect(normalizeTexForKatex("\\\\=")).toBe("\\\\=");
  // Tex `\\\=` (three backslashes then `=`): the run is odd, so the whole run
  // plus `=` is one standalone accent and normalizes to `=`.
  expect(normalizeTexForKatex("\\\\\\=")).toBe("=");
});

test("normalizing twice equals normalizing once", () => {
  for (const sample of PARITY_CORPUS) {
    expect(normalizeTexForKatex(normalizeTexForKatex(sample))).toBe(normalizeTexForKatex(sample));
  }
});

test("an equals accent inside a group stays literal text", () => {
  expect(normalizeTexForKatex("x \\text{\\= not here}")).toBe("x \\text{\\= not here}");
  expect(normalizeTexForKatex("\\text{\\= x} \\= y")).toBe("\\text{\\= x} = y");
});

test("an equals accent inside a subscript group is intentionally left untouched", () => {
  // Residual behavior of the group-depth guard: `x_{\=}` keeps its `\=`.
  // Documented trade-off — KaTeX accepts a subscript group without an
  // argument to `\=`, so leaving it alone never regresses a formula the
  // group guard protects (`\text{...}`), at the cost of this rare shape.
  expect(normalizeTexForKatex("x_{\\=}")).toBe("x_{\\=}");
});

test("formulas without a standalone accent pass through byte-identical", () => {
  const samples = [
    "e^{i\\pi} + 1 = 0", "a \\approx b \\neq c", "\\begin{bmatrix}2 & 8 \\\\ 3 & 1\\end{bmatrix}",
    "\\hat{\\imath}\\,\\!q_{i}", "",
    // Unpinned edge forms the reviewer asked to record: `\{\=\}` keeps both
    // escapes and the accent, and `x_{\=}` keeps its accent (group guard).
    "\\{\\=\\}", "x_{\\=}",
  ];
  for (const sample of samples) {
    expect(normalizeTexForKatex(sample)).toBe(sample);
  }
  // A stray `}` after a standalone `\=` does not protect the accent: the
  // `}` is unmatched, so `\=` still normalizes and the `}` passes through.
  expect(normalizeTexForKatex("a \\= } b")).toBe("a = } b");
});

test("the browser island mirror of normalizeTexForKatex agrees on the whole corpus", () => {
  // `assets/document-renderer.js` mirrors the TS helper for the browser
  // island (a plain asset that cannot import TS). `nsh test` compiles the
  // asset into a module, so its copy is imported directly here; the two
  // implementations must agree on every corpus sample, including the
  // reviewer's edge cases. (Evaluating the IIFE with `new Function` is not
  // possible in the test runtime, which runs no code from strings.)
  for (const sample of PARITY_CORPUS) {
    expect(normalizeTexForKatexIsland(sample)).toBe(normalizeTexForKatex(sample));
  }
});
