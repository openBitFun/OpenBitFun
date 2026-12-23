// `normalizeTexForKatex` rewrites standalone `\=` accents into plain `=` so
// display math with ggml-style formulas renders instead of falling back to the
// source box (issue #4279). Mirrored in `assets/document-renderer.js`.
import { expect, test } from "nsh/test";
import { normalizeTexForKatex } from "../src/ui/markdown";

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
  // Tex `\\=` (an escaped `\\` pair consumed by the `\=`): untouched.
  expect(normalizeTexForKatex("\\\\=")).toBe("\\\\=");
});

test("normalizing twice equals normalizing once", () => {
  const samples = [
    "a \\= b", GGML_LIKE, "a \\=o b", "\\={x}", "a \\\\= b", "\\\\\\=", "\\=", "\\", "\\\\", "=\\=",
    "x \\\\ y \\= z \\=o w \\={v}",
  ];
  for (const sample of samples) {
    expect(normalizeTexForKatex(normalizeTexForKatex(sample))).toBe(normalizeTexForKatex(sample));
  }
});

test("an equals accent inside a group stays literal text", () => {
  expect(normalizeTexForKatex("x \\text{\\= not here}")).toBe("x \\text{\\= not here}");
  expect(normalizeTexForKatex("\\text{\\= x} \\= y")).toBe("\\text{\\= x} = y");
});

test("formulas without a standalone accent pass through byte-identical", () => {
  const samples = [
    "e^{i\\pi} + 1 = 0", "a \\approx b \\neq c", "\\begin{bmatrix}2 & 8 \\\\ 3 & 1\\end{bmatrix}",
    "\\hat{\\imath}\\,\\!q_{i}", "",
  ];
  for (const sample of samples) {
    expect(normalizeTexForKatex(sample)).toBe(sample);
  }
});