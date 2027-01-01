//! Lists the symbols of a document (functions, types, headings, sections) for an outline.
//!
//! The text is read line by line with patterns for common declarations; no
//! language server is involved, so it works for unsaved text and for files of
//! a remote workspace alike. Nesting follows indentation, or the heading level
//! in Markdown.
//!
//! Adapted from Winc v0.1.970, Copyright 2026 Chenyme and DEEIX AI, licensed
//! under Apache-2.0. See `THIRD_PARTY_NOTICES.md`.

use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

/// Symbols listed at most; generated files can hold far more than a list is useful for.
pub const MAX_OUTLINE_SYMBOLS: usize = 5_000;
/// A container's label appears once per child in the response. Bound it before
/// storing it on the parent stack so a long heading cannot multiply the payload.
const MAX_LABEL_BYTES: usize = 256;

fn display_label(mut label: String) -> String {
    if label.len() > MAX_LABEL_BYTES {
        label.truncate(label.floor_char_boundary(MAX_LABEL_BYTES - '…'.len_utf8()));
        label.push('…');
    }
    label
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutlineSymbolKind {
    Function,
    /// A function directly inside a type or module.
    Method,
    Type,
    Module,
    /// A top-level constant or variable.
    Variable,
    /// A Markdown heading.
    Heading,
    /// A section of a configuration file.
    Section,
}

impl OutlineSymbolKind {
    /// Whether later, deeper symbols nest inside it.
    fn contains(self) -> bool {
        !matches!(self, Self::Variable | Self::Section)
    }
}

/// One row of the outline, in document order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutlineSymbol {
    pub name: String,
    pub kind: OutlineSymbolKind,
    /// Line number, from 1.
    pub line: usize,
    /// 0 for a top-level symbol.
    pub depth: usize,
    /// The enclosing symbol, or the receiver type of a Go method.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub container: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentOutline {
    pub symbols: Vec<OutlineSymbol>,
    /// Whether symbols past `MAX_OUTLINE_SYMBOLS` were left out.
    pub truncated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Family {
    Markdown,
    Latex,
    Ini,
    Yaml,
    Sql,
    Make,
    Shell,
    Python,
    Go,
    Rust,
    /// C, C++, Objective-C.
    C,
    /// ArkTS: a call with a trailing closure looks like a method.
    ArkTs,
    /// Languages whose methods read `name(args) {`.
    Braces,
    Other,
}

/// What the scan has to know about a language.
struct Language {
    family: Family,
    line_comments: &'static [&'static str],
    block_comments: &'static [(&'static str, &'static str)],
}

const C_BLOCK: &[(&str, &str)] = &[("/*", "*/")];

/// The language of a file by its name, `None` when it has no outline.
fn language_of(path: &str) -> Option<Language> {
    let name = path.rsplit(['/', '\\']).next().unwrap_or(path);
    let lower = name.to_ascii_lowercase();
    let extension = lower.rsplit_once('.').map(|(_, extension)| extension);
    let language = |family, line_comments, block_comments| {
        Some(Language {
            family,
            line_comments,
            block_comments,
        })
    };
    if matches!(lower.as_str(), "makefile" | "gnumakefile") {
        return language(Family::Make, &["#"], &[]);
    }
    if matches!(
        lower.as_str(),
        "gemfile" | "rakefile" | "podfile" | "vagrantfile"
    ) {
        return language(Family::Other, &["#"], &[("=begin", "=end")]);
    }
    if matches!(
        lower.as_str(),
        ".bashrc" | ".zshrc" | ".profile" | ".bash_profile" | ".zprofile"
    ) {
        return language(Family::Shell, &["#"], &[]);
    }
    match extension? {
        "md" | "markdown" | "mdx" => language(Family::Markdown, &[], &[]),
        "tex" | "ltx" => language(Family::Latex, &["%"], &[]),
        "toml" => language(Family::Ini, &["#"], &[]),
        "ini" | "cfg" | "conf" | "properties" | "editorconfig" => {
            language(Family::Ini, &["#", ";"], &[])
        }
        "yaml" | "yml" => language(Family::Yaml, &["#"], &[]),
        "sql" => language(Family::Sql, &["--"], C_BLOCK),
        "mk" | "mak" => language(Family::Make, &["#"], &[]),
        "sh" | "bash" | "zsh" | "ksh" | "fish" => language(Family::Shell, &["#"], &[]),
        "py" | "pyi" | "pyw" => language(Family::Python, &["#"], &[]),
        "go" => language(Family::Go, &["//"], C_BLOCK),
        "rs" => language(Family::Rust, &["//"], C_BLOCK),
        "c" | "h" | "cc" | "cpp" | "cxx" | "hh" | "hpp" | "hxx" | "ino" | "m" | "mm" => {
            language(Family::C, &["//"], C_BLOCK)
        }
        "ets" => language(Family::ArkTs, &["//"], C_BLOCK),
        "js" | "jsx" | "mjs" | "cjs" | "ts" | "tsx" | "mts" | "cts" | "java" | "groovy"
        | "gradle" | "scala" | "kt" | "kts" | "cs" | "wxs" => {
            language(Family::Braces, &["//"], C_BLOCK)
        }
        "vue" | "svelte" => language(Family::Braces, &["//"], &[("/*", "*/"), ("<!--", "-->")]),
        "swift" | "dart" | "zig" | "proto" | "graphql" | "gql" => {
            language(Family::Other, &["//", "#"], C_BLOCK)
        }
        "php" => language(Family::Other, &["//", "#"], C_BLOCK),
        "rb" => language(Family::Other, &["#"], &[("=begin", "=end")]),
        "lua" => language(Family::Other, &["--"], &[]),
        "ex" | "exs" | "jl" | "nim" | "r" | "pl" => language(Family::Other, &["#"], &[]),
        "ps1" | "psm1" => language(Family::Other, &["#"], &[("<#", "#>")]),
        _ => None,
    }
}

/// An identifier. `IDENT` and `ANNOTATIONS` in the patterns below stand for these.
const IDENT: &str = r"[\w$--\d][\w$]*";
fn regex(pattern: &str) -> Regex {
    let pattern = pattern.replace("ANNOTATIONS", ANNOTATIONS);
    Regex::new(&pattern.replace("IDENT", IDENT)).expect("outline pattern")
}
/// Annotations or decorators on the same line, before a declaration: `@Name(args)`.
const ANNOTATIONS: &str = r"(?:@IDENT(?:\.IDENT)*(?:\([^()]*\))?\s+)*";
/// A keyword (`fn`, `def`, `class`, ...) and a name, after any modifiers.
static DECLARATION: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r#"^\s*ANNOTATIONS(?:(?:pub(?:\s*\([^)]*\))?|export|default|declare|abstract|final|sealed|open|data|inline|value|private|public|protected|internal|static|async|unsafe|extern(?:\s+"[^"]*")?|const|override|suspend|partial|enum|annotation|companion)\s+)*(?P<kw>fn|def|func|function\*?|fun|class|struct|enum|trait|interface|type|union|mod|module|namespace|protocol|extension|object|record|macro_rules!)\s+(?:<[^>]*>\s*)?(?:IDENT\.)*(?P<name>IDENT)"#,
    )
});
/// `func (s *Server) Name(`.
static GO_METHOD: LazyLock<Regex> = LazyLock::new(|| {
    regex(r"^func\s*\(\s*(?:IDENT\s+)?\*?\s*(?P<recv>IDENT)(?:\[[^\]]*\])?\s*\)\s*(?P<name>IDENT)")
});
/// `impl Trait for Type`: the name is everything between `impl` and `where` or `{`.
static RUST_IMPL: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r"^\s*(?:unsafe\s+)?impl\b\s*(?:<[^{]*?>)?\s*(?P<name>[^{;<\s][^{;]*?)\s*(?:\bwhere\b.*|\{.*)?$",
    )
});
/// `const run = async (a) => ...`, `export let f = function`.
static ARROW: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r"^\s*(?:export\s+)?(?:const|let|var)\s+(?P<name>IDENT)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^()]*\)\s*(?::[^=]+)?=>|IDENT\s*=>)",
    )
});
/// An indented `name(a, b) {`. Quotes are refused among the arguments, which leaves out
/// calls such as `it("works", function () {`.
static METHOD: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r#"^\s+ANNOTATIONS(?:(?:public|private|protected|static|async|override|abstract|final|synchronized|virtual|internal|open|readonly|get|set)\s+)*(?:[\w<>\[\],.?*&:]+\s+)?(?P<name>IDENT)\s*(?:<[^>]*>)?\s*\([^;()"'`]*\)\s*(?::\s*[^{;=]+)?(?:throws\s+[\w., ]+)?(?:const\s*)?\{\s*$"#,
    )
});
/// The start of an indented C++ function; constructors and destructors have no return type.
static C_MEMBER_START: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r"^\s+(?:\[\[[^\]]*\]\]\s*)*(?P<head>[A-Za-z_][\w:<>,*&\s]*[\s*&])?(?P<name>~?IDENT)\s*\(",
    )
});
/// Lines read ahead for a wrapped C++ signature.
const C_SIGNATURE_LINES: usize = 16;
/// Bytes read ahead for a wrapped C++ signature, which bounds files with very long lines.
const C_SIGNATURE_BYTES: usize = 4096;
/// An unindented return type, a name and `(`, without a `;` on the line.
static C_FUNCTION: LazyLock<Regex> = LazyLock::new(|| {
    regex(r"^(?P<head>[A-Za-z_][\w:<>,*&\s]*[\s*&])(?P<name>[A-Za-z_~][\w:~]*)\s*\([^;]*$")
});
/// `#define NAME`.
static C_DEFINE: LazyLock<Regex> = LazyLock::new(|| regex(r"^\s*#\s*define\s+(?P<name>IDENT)"));
/// A definition whose return type is on the line above.
static C_BARE_FUNCTION: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^(?P<name>[A-Za-z_]\w*)\s*\([^;]*$"));
/// A line that is only a type: `static void`.
static C_TYPE_LINE: LazyLock<Regex> = LazyLock::new(|| regex(r"^[A-Za-z_][\w\s*&]*$"));
/// A global or `extern` declaration.
static C_GLOBAL: LazyLock<Regex> = LazyLock::new(|| {
    regex(r"^(?P<head>(?:[A-Za-z_]\w*[\s*&]+)+)(?P<name>[A-Za-z_]\w*)\s*(?:\[[^\]]*\]\s*)*[;,=]")
});
/// `typedef unsigned char u8;`.
static C_TYPEDEF: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^typedef\b[^;(]*[\s*](?P<name>[A-Za-z_]\w*)\s*(?:\[[^\]]*\]\s*)*;"));
/// `typedef void (*uart_cb_t)(uint8_t);`.
static C_TYPEDEF_POINTER: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^typedef\b[^;]*\(\s*\*\s*(?P<name>[A-Za-z_]\w*)\s*\)\s*\("));
/// The name after a closing brace: `} app_state_t;`.
static C_CLOSE: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^\}\s*(?P<name>[A-Za-z_]\w*)\s*(?:\[[^\]]*\]\s*)*[,;=]"));
/// `__attribute__((...))`.
static C_ATTRIBUTE: LazyLock<Regex> =
    LazyLock::new(|| regex(r"__attribute__\s*\(\((?:[^()]|\([^()]*\))*\)\)"));
/// Words that start a C statement rather than a declaration.
const C_STATEMENTS: &[&str] = &[
    "return", "else", "if", "while", "for", "switch", "case", "default", "typedef", "goto",
    "break", "continue", "do", "sizeof",
];
/// An unindented constant or variable.
static TOP_VARIABLE: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r"^(?:export\s+)?(?:pub(?:\s*\([^)]*\))?\s+)?(?:const|static|let|var|val)\s+(?:mut\s+)?(?P<name>IDENT)",
    )
});
/// An unindented Python assignment, not a comparison.
static PY_ASSIGN: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^(?P<name>IDENT)\s*(?::[^=]*)?=(?:[^=]|$)"));
/// `name() {` or `function name {`.
static SHELL_FUNCTION: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^\s*(?:function\s+(?P<name>[\w.:-]+)|(?P<bare>[\w.:-]+)\s*\(\))"));
/// `build: deps`; `:=` is an assignment.
static MAKE_TARGET: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^(?P<name>[\w./%$(){}-]+)\s*::?(?:[^=]|$)"));
/// A Markdown heading; trailing `#`s are not part of it.
static HEADING: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^(?P<hashes>#{1,6})\s+(?P<name>.*?)\s*#*\s*$"));
/// `\section{Name}`, from `\part` down to `\paragraph`.
static LATEX_HEADING: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^\s*\\(?P<kind>part|chapter|(?:sub){0,2}section|paragraph)\*?(?:\[[^\]]*\])?\{(?P<name>.+)\}",
    )
    .expect("outline pattern")
});

/// `[name]` or `[[name]]`.
static SECTION: LazyLock<Regex> = LazyLock::new(|| regex(r"^\s*\[\[?\s*(?P<name>[^\]]+?)\s*\]\]?"));
/// An unindented YAML key, quoted or not.
static YAML_KEY: LazyLock<Regex> =
    LazyLock::new(|| regex(r#"^(?P<name>[\w.-]+|"[^"]+"|'[^']+')\s*:(?:\s|$)"#));
/// `CREATE TABLE IF NOT EXISTS name`.
static SQL_CREATE: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r#"(?i)^\s*create\s+(?:or\s+replace\s+)?(?:temp(?:orary)?\s+)?(?P<kw>table|view|function|procedure|index|trigger|type|schema|sequence)\s+(?:if\s+not\s+exists\s+)?(?P<name>[\w."`\[\]]+)"#,
    )
});
/// Words that look like a method in front of `(...) {` but are statements.
const NOT_NAMES: &[&str] = &[
    "if",
    "for",
    "while",
    "switch",
    "catch",
    "with",
    "return",
    "else",
    "do",
    "try",
    "new",
    "function",
    "synchronized",
    "foreach",
    "using",
    "lock",
    "fixed",
    "when",
    "sizeof",
    "typeof",
];

/// A recognized declaration: name, kind, and level (indentation, or heading level).
struct Found {
    name: String,
    kind: OutlineSymbolKind,
    level: usize,
    container: Option<String>,
}

/// The outline of `text`, the content of the file at `path`.
pub fn document_outline(path: &str, text: &str) -> DocumentOutline {
    let mut outline = DocumentOutline::default();
    let Some(language) = language_of(path) else {
        return outline;
    };
    let lines: Vec<&str> = text.lines().collect();
    let lua = path.to_ascii_lowercase().ends_with(".lua");
    let mut parents: Vec<(usize, String, OutlineSymbolKind)> = Vec::new();
    let mut skip = Skip::default();
    let mut c = CContext::default();

    for (index, content) in lines.iter().copied().enumerate() {
        if skip.line(content, &language, lua) {
            continue;
        }
        let recognized = if language.family == Family::C {
            let recognized = recognize_c(content, &c);
            c.advance(content);
            recognized
                .or_else(|| recognize(content, &language))
                .or_else(|| {
                    let indent = indent_width(content);
                    let parent = parents.iter().rev().find(|(level, ..)| *level < indent)?;
                    let owner = match parent {
                        (_, name, OutlineSymbolKind::Type) => Some(name.as_str()),
                        (_, _, OutlineSymbolKind::Module) => None,
                        _ => return None,
                    };
                    recognize_c_member(&lines, index, indent, owner)
                })
        } else {
            recognize(content, &language)
        };
        let Some(Found {
            name,
            kind,
            level,
            container,
        }) = recognized
        else {
            continue;
        };
        let name = display_label(name);
        while parents.last().is_some_and(|(outer, ..)| *outer >= level) {
            parents.pop();
        }
        let parent = parents.last();
        // Inside an ArkTS function, `Column() {` builds a component.
        if language.family == Family::ArkTs
            && kind == OutlineSymbolKind::Function
            && matches!(
                parent,
                Some((
                    _,
                    _,
                    OutlineSymbolKind::Function | OutlineSymbolKind::Method
                ))
            )
            && !DECLARATION.is_match(content)
            && !ARROW.is_match(content)
        {
            continue;
        }
        let kind = match (kind, parent) {
            (
                OutlineSymbolKind::Function,
                Some((_, _, OutlineSymbolKind::Type | OutlineSymbolKind::Module)),
            ) => OutlineSymbolKind::Method,
            _ => kind,
        };
        let container = container
            .map(display_label)
            .or_else(|| parent.map(|(_, name, _)| name.clone()));
        let depth = parents.len();
        if kind.contains() {
            parents.push((level, name.clone(), kind));
        }
        if outline.symbols.len() == MAX_OUTLINE_SYMBOLS {
            outline.truncated = true;
            break;
        }
        outline.symbols.push(OutlineSymbol {
            name,
            kind,
            line: index + 1,
            depth,
            container,
        });
    }
    outline
}

/// Tracks comments and multi-line strings, whose lines hold no symbols.
#[derive(Default)]
struct Skip {
    /// How the open block comment ends.
    block_comment: Option<&'static str>,
    /// How the open Lua long bracket ends.
    long_bracket: Option<String>,
    /// Inside a Python triple-quoted string.
    docstring: bool,
    /// How the open Markdown code fence was written.
    fence: Option<&'static str>,
}

impl Skip {
    /// Whether to skip `content`; also carries the state on to the next line.
    fn line(&mut self, content: &str, language: &Language, lua: bool) -> bool {
        let trimmed = content.trim_start();
        if language.family == Family::Markdown {
            let mark = ["```", "~~~"]
                .into_iter()
                .find(|mark| trimmed.starts_with(mark));
            return match (self.fence, mark) {
                (None, Some(mark)) => {
                    self.fence = Some(mark);
                    true
                }
                (Some(open), Some(mark)) if open == mark => {
                    self.fence = None;
                    true
                }
                (open, _) => open.is_some(),
            };
        }
        if let Some(close) = self.block_comment {
            self.block_comment = (!content.contains(close)).then_some(close);
            return true;
        }
        for &(open, close) in language.block_comments {
            if let Some(rest) = trimmed.strip_prefix(open) {
                self.block_comment = (!rest.contains(close)).then_some(close);
                return true;
            }
        }
        if lua {
            if let Some(close) = &self.long_bracket {
                if content.contains(close.as_str()) {
                    self.long_bracket = None;
                }
                return true;
            }
            // `local text = [[` still declares; `--[[` is a comment below.
            self.long_bracket = long_bracket_left_open(content);
        }
        if language.family == Family::Python {
            let quotes = content.matches("\"\"\"").count() + content.matches("'''").count();
            let inside = self.docstring;
            if quotes % 2 == 1 {
                self.docstring = !self.docstring;
            }
            if inside || (quotes > 0 && trimmed.starts_with(['"', '\''])) {
                return true;
            }
        }
        language
            .line_comments
            .iter()
            .any(|comment| trimmed.starts_with(comment))
    }
}

/// How a Lua long bracket (`[[`, `[==[`) left open on this line ends. Brackets
/// in quotes do not count, nor do those in a comment unless they start it.
fn long_bracket_left_open(content: &str) -> Option<String> {
    let bytes = content.as_bytes();
    let mut at = 0;
    while at < bytes.len() {
        if let quote @ (b'"' | b'\'') = bytes[at] {
            at += 1;
            while at < bytes.len() && bytes[at] != quote {
                at += 1 + usize::from(bytes[at] == b'\\');
            }
            at += 1;
            continue;
        }
        let commented = bytes[at..].starts_with(b"--");
        let open = at + if commented { 2 } else { 0 };
        let level = bytes[open..].strip_prefix(b"[").and_then(|inner| {
            let level = inner.iter().take_while(|&&byte| byte == b'=').count();
            (inner.get(level) == Some(&b'[')).then_some(level)
        });
        match level {
            Some(level) => {
                let close = format!("]{}]", "=".repeat(level));
                let body = open + level + 2;
                match content[body..].find(&close) {
                    Some(end) => at = body + end + close.len(),
                    None => return Some(close),
                }
            }
            None if commented => return None,
            None => at += 1,
        }
    }
    None
}

/// What the lines before say about a C declaration.
#[derive(Default)]
struct CContext {
    /// The last line that was not blank.
    previous: String,
    /// Inside the braces of a `typedef`: the name after them is a type.
    typedef_block: bool,
}

impl CContext {
    fn advance(&mut self, content: &str) {
        if content.trim().is_empty() {
            return;
        }
        if content.starts_with("typedef") && !content.contains(';') {
            self.typedef_block = true;
        } else if content.starts_with('}') {
            self.typedef_block = false;
        }
        content.clone_into(&mut self.previous);
    }
}

fn found(name: &str, kind: OutlineSymbolKind, level: usize) -> Option<Found> {
    Some(Found {
        name: name.to_owned(),
        kind,
        level,
        container: None,
    })
}

/// Unindented C declarations that `recognize` does not cover.
fn recognize_c(content: &str, c: &CContext) -> Option<Found> {
    if content.starts_with(char::is_whitespace) {
        return None;
    }
    if let Some(caps) = C_TYPEDEF_POINTER
        .captures(content)
        .or_else(|| C_TYPEDEF.captures(content))
    {
        return found(&caps["name"], OutlineSymbolKind::Type, 0);
    }
    if let Some(caps) = C_CLOSE.captures(content) {
        let kind = if c.typedef_block {
            OutlineSymbolKind::Type
        } else {
            OutlineSymbolKind::Variable
        };
        return found(&caps["name"], kind, 0);
    }
    let first = content
        .split(|ch: char| !(ch.is_alphanumeric() || ch == '_'))
        .next()
        .unwrap_or_default();
    if C_STATEMENTS.contains(&first) {
        return None;
    }
    let plain = C_ATTRIBUTE.replace_all(content, " ");
    if plain != content {
        if let Some(caps) = C_FUNCTION.captures(plain.trim_start()) {
            if !NOT_NAMES.contains(&&caps["name"]) {
                return found(&caps["name"], OutlineSymbolKind::Function, 0);
            }
        }
    }
    if let Some(caps) = C_BARE_FUNCTION.captures(content) {
        let previous = c.previous.split_whitespace().next().unwrap_or_default();
        if !NOT_NAMES.contains(&&caps["name"])
            && C_TYPE_LINE.is_match(&c.previous)
            && !C_STATEMENTS.contains(&previous)
        {
            return found(&caps["name"], OutlineSymbolKind::Function, 0);
        }
    }
    let caps = C_GLOBAL.captures(content)?;
    let head = caps["head"].trim_end_matches(|ch: char| ch.is_whitespace() || ch == '*');
    // `a * b;` multiplies; `struct node;` declares ahead.
    let multiply = !head.contains(char::is_whitespace) && caps["head"].ends_with(" * ");
    let forward = matches!(head, "struct" | "enum" | "union" | "class");
    if multiply || forward {
        return None;
    }
    found(&caps["name"], OutlineSymbolKind::Variable, 0)
}

/// An indented C++ function with a body, whose signature may wrap. `owner` is
/// the enclosing type: without a return type only its constructors count.
fn recognize_c_member(
    lines: &[&str],
    index: usize,
    indent: usize,
    owner: Option<&str>,
) -> Option<Found> {
    let content = lines[index];
    let caps = C_MEMBER_START.captures(content)?;
    let name = &caps["name"];
    let first = content.split_whitespace().next()?;
    if NOT_NAMES.contains(&name) || NOT_NAMES.contains(&first) || C_STATEMENTS.contains(&first) {
        return None;
    }
    if caps.name("head").is_none() && owner != Some(name.trim_start_matches('~')) {
        return None;
    }
    let mut signature = CSignature {
        depth: 1,
        comment: false,
    };
    let mut bytes = content.len();
    let mut body = signature.scan(&content[caps.get(0)?.end()..]);
    for line in lines.iter().skip(index + 1).take(C_SIGNATURE_LINES) {
        bytes += line.len();
        if body.is_some() || bytes > C_SIGNATURE_BYTES {
            break;
        }
        body = signature.scan(line);
    }
    if body != Some(true) {
        return None;
    }
    found(name, OutlineSymbolKind::Function, indent)
}

/// Reads what follows the `(` of a function to tell a body from a declaration.
struct CSignature {
    /// Open parentheses; 0 is past the parameter list.
    depth: usize,
    comment: bool,
}

impl CSignature {
    /// `Some(true)` at a body or an initializer list, `Some(false)` at the end
    /// of a declaration or at anything a signature cannot hold.
    fn scan(&mut self, line: &str) -> Option<bool> {
        let bytes = line.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            let next = bytes.get(i + 1).copied();
            if self.comment {
                let closed = bytes[i] == b'*' && next == Some(b'/');
                self.comment = !closed;
                i += if closed { 2 } else { 1 };
                continue;
            }
            match bytes[i] {
                b'/' if next == Some(b'/') => return None,
                b'/' if next == Some(b'*') => {
                    self.comment = true;
                    i += 1;
                }
                quote @ (b'"' | b'\'') => {
                    i += 1;
                    while i < bytes.len() && bytes[i] != quote {
                        i += if bytes[i] == b'\\' { 2 } else { 1 };
                    }
                }
                b'(' => self.depth += 1,
                b')' if self.depth == 0 => return Some(false),
                b')' => self.depth -= 1,
                _ if self.depth > 0 => {}
                b'{' => return Some(true),
                // `::` qualifies a trailing return type; `:` starts the initializers.
                b':' if next == Some(b':') => i += 1,
                b':' => return Some(true),
                b'-' if next == Some(b'>') => i += 1,
                b';' | b'=' | b'}' | b',' | b'?' | b'.' | b'+' | b'-' | b'/' | b'|' | b'^'
                | b'!' | b'%' => return Some(false),
                _ => {}
            }
            i += 1;
        }
        None
    }
}

fn recognize(content: &str, language: &Language) -> Option<Found> {
    let indent = indent_width(content);
    match language.family {
        Family::Markdown => {
            let caps = HEADING.captures(content)?;
            let level = caps["hashes"].len();
            return (!caps["name"].is_empty())
                .then(|| found(&caps["name"], OutlineSymbolKind::Heading, level))?;
        }
        Family::Latex => {
            let caps = LATEX_HEADING.captures(content)?;
            let level = match &caps["kind"] {
                "part" => 0,
                "chapter" => 1,
                "section" => 2,
                "subsection" => 3,
                "subsubsection" => 4,
                _ => 5,
            };
            return found(&caps["name"], OutlineSymbolKind::Heading, level);
        }
        Family::Ini => {
            return found(
                &SECTION.captures(content)?["name"],
                OutlineSymbolKind::Section,
                indent,
            );
        }
        Family::Yaml => {
            let caps = YAML_KEY.captures(content)?;
            return found(&caps["name"], OutlineSymbolKind::Section, indent);
        }
        Family::Sql => {
            let caps = SQL_CREATE.captures(content)?;
            let kind = match caps["kw"].to_lowercase().as_str() {
                "function" | "procedure" | "trigger" => OutlineSymbolKind::Function,
                _ => OutlineSymbolKind::Type,
            };
            return found(&caps["name"], kind, indent);
        }
        Family::Make => {
            let caps = MAKE_TARGET.captures(content)?;
            return (!caps["name"].starts_with('.'))
                .then(|| found(&caps["name"], OutlineSymbolKind::Function, indent))?;
        }
        Family::Shell => {
            let caps = SHELL_FUNCTION.captures(content)?;
            let name = caps.name("name").or_else(|| caps.name("bare"))?;
            return found(name.as_str(), OutlineSymbolKind::Function, indent);
        }
        Family::Go => {
            if let Some(caps) = GO_METHOD.captures(content) {
                return Some(Found {
                    name: caps["name"].to_owned(),
                    kind: OutlineSymbolKind::Method,
                    level: indent,
                    container: Some(caps["recv"].to_owned()),
                });
            }
        }
        Family::Rust => {
            if let Some(caps) = RUST_IMPL.captures(content) {
                return found(caps["name"].trim_end(), OutlineSymbolKind::Module, indent);
            }
        }
        _ => {}
    }
    if let Some(caps) = DECLARATION.captures(content) {
        if !c_type_use(&caps, content, language) {
            let kind = match &caps["kw"] {
                "mod" | "module" | "namespace" | "extension" => OutlineSymbolKind::Module,
                "class" | "struct" | "enum" | "trait" | "interface" | "type" | "union"
                | "protocol" | "object" | "record" => OutlineSymbolKind::Type,
                _ => OutlineSymbolKind::Function,
            };
            return found(&caps["name"], kind, indent);
        }
    }
    if let Some(caps) = ARROW.captures(content) {
        return found(&caps["name"], OutlineSymbolKind::Function, indent);
    }
    if matches!(language.family, Family::C | Family::ArkTs | Family::Braces) {
        if let Some(caps) = METHOD.captures(content) {
            if !NOT_NAMES.contains(&&caps["name"]) {
                return found(&caps["name"], OutlineSymbolKind::Function, indent);
            }
        }
    }
    if language.family == Family::C {
        if let Some(caps) = C_FUNCTION.captures(content) {
            let first = caps["head"].split_whitespace().next().unwrap_or_default();
            if !C_STATEMENTS.contains(&first) && !NOT_NAMES.contains(&&caps["name"]) {
                return found(&caps["name"], OutlineSymbolKind::Function, indent);
            }
        }
        // `static int x` puts the type first: `recognize_c` has read those.
        let caps = C_DEFINE.captures(content)?;
        return found(&caps["name"], OutlineSymbolKind::Variable, indent);
    }
    if let Some(caps) = TOP_VARIABLE.captures(content) {
        return found(&caps["name"], OutlineSymbolKind::Variable, indent);
    }
    if language.family == Family::Python {
        let caps = PY_ASSIGN.captures(content)?;
        return found(&caps["name"], OutlineSymbolKind::Variable, indent);
    }
    None
}

/// `struct node *next;` uses a type; `struct node {` declares it.
fn c_type_use(caps: &regex::Captures<'_>, content: &str, language: &Language) -> bool {
    if language.family != Family::C || !matches!(&caps["kw"], "struct" | "enum" | "union") {
        return false;
    }
    let Some(name) = caps.name("name") else {
        return false;
    };
    let rest = content[name.end()..].trim_start();
    !(rest.is_empty() || rest.starts_with(['{', ':']) || rest.starts_with("//"))
}

/// Columns of leading white space; a tab counts for four.
fn indent_width(content: &str) -> usize {
    content
        .chars()
        .take_while(|ch| ch.is_whitespace())
        .map(|ch| if ch == '\t' { 4 } else { 1 })
        .sum()
}

#[cfg(test)]
mod tests;
