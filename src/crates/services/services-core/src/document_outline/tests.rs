//! Declarations of each language, and lines in comments and strings that only look like one.

use super::*;

fn outline(extension: &str, text: &str) -> Vec<(String, &'static str, Option<String>)> {
    document_outline(&format!("x.{extension}"), text)
        .symbols
        .into_iter()
        .map(|symbol| {
            let kind = match symbol.kind {
                OutlineSymbolKind::Function => "function",
                OutlineSymbolKind::Method => "method",
                OutlineSymbolKind::Type => "type",
                OutlineSymbolKind::Module => "module",
                OutlineSymbolKind::Variable => "variable",
                OutlineSymbolKind::Heading => "heading",
                OutlineSymbolKind::Section => "section",
            };
            (symbol.name, kind, symbol.container)
        })
        .collect()
}

fn names(extension: &str, text: &str) -> Vec<String> {
    outline(extension, text)
        .into_iter()
        .map(|(name, ..)| name)
        .collect()
}

#[test]
fn rust_items_and_impls() {
    let text = "\
//! fn not_this
use std::fmt;

pub const LIMIT: usize = 3;

pub(crate) struct Server {
    port: u16,
}

impl fmt::Display for Server {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let inner = 1;
        Ok(())
    }
}

/* fn hidden() {
} */
pub async fn run() {}
macro_rules! log { () => {} }
";
    assert_eq!(
        outline("rs", text),
        [
            ("LIMIT".into(), "variable", None),
            ("Server".into(), "type", None),
            ("fmt::Display for Server".into(), "module", None),
            (
                "fmt".into(),
                "method",
                Some("fmt::Display for Server".into())
            ),
            ("run".into(), "function", None),
            ("log".into(), "function", None),
        ]
    );
}

#[test]
fn python_classes_methods_and_module_names() {
    let text = "\
\"\"\"
def not_this():
\"\"\"
VERSION = \"1\"

class Shop:
    tax = 0.1

    def total(self):
        count = 1
        def inner():
            pass

# def commented():
async def main():
    pass
";
    assert_eq!(
        outline("py", text),
        [
            ("VERSION".into(), "variable", None),
            ("Shop".into(), "type", None),
            ("total".into(), "method", Some("Shop".into())),
            ("inner".into(), "function", Some("total".into())),
            ("main".into(), "function", None),
        ]
    );
}

#[test]
fn javascript_functions_classes_and_methods() {
    let text = "\
export default class Cart {
  constructor(items) {
    this.items = items;
  }
  async total(tax) {
    if (tax) {
      return 1;
    }
  }
}
export const sum = (a, b) => a + b;
const label = 'x';
function render() {}
describe('cart', () => {
  it(\"adds\", function () {
  });
});
";
    assert_eq!(
        outline("js", text),
        [
            ("Cart".into(), "type", None),
            ("constructor".into(), "method", Some("Cart".into())),
            ("total".into(), "method", Some("Cart".into())),
            ("sum".into(), "function", None),
            ("label".into(), "variable", None),
            ("render".into(), "function", None),
        ]
    );
}

#[test]
fn go_c_and_java() {
    let go = "type Server struct {}\n\nfunc (s *Server) Start() error {\n}\n\nfunc main() {\n}\n";
    assert_eq!(
        outline("go", go),
        [
            ("Server".into(), "type", None),
            ("Start".into(), "method", Some("Server".into())),
            ("main".into(), "function", None),
        ]
    );

    let c = "#define MAX 3\nstatic int count(const char *s)\n{\n    return strlen(s);\n}\nint x = foo(3);\n";
    assert_eq!(names("c", c), ["MAX", "count", "x"]);

    let java = "public class App {\n    public static void main(String[] args) {\n        while (true) {\n        }\n    }\n}\n";
    assert_eq!(
        outline("java", java),
        [
            ("App".into(), "type", None),
            ("main".into(), "method", Some("App".into())),
        ]
    );
}

#[test]
fn headings_sections_and_others() {
    let md = "# Title\n\n```sh\n# not a heading\n```\n## Install ##\n### Mac\n## Usage\n";
    assert_eq!(
        outline("md", md),
        [
            ("Title".into(), "heading", None),
            ("Install".into(), "heading", Some("Title".into())),
            ("Mac".into(), "heading", Some("Install".into())),
            ("Usage".into(), "heading", Some("Title".into())),
        ]
    );

    assert_eq!(
        names("toml", "[package]\nname = \"x\"\n[[bin]]\n"),
        ["package", "bin"]
    );
    assert_eq!(
        names("sh", "# deploy() {\ndeploy() {\n}\nfunction clean {\n}\n"),
        ["deploy", "clean"]
    );
    assert_eq!(
        names(
            "sql",
            "CREATE TABLE IF NOT EXISTS users (\n);\ncreate view v as select 1;\n"
        ),
        ["users", "v"]
    );
    assert!(names("json", "{\"a\": 1}").is_empty());
}

#[test]
fn arkts_components_list_their_members_but_not_the_components_they_build() {
    let text = "\
@Entry
@Component
struct Index {
  @State message: string = 'Hello';

  aboutToAppear(): void {
    this.load();
  }

  @Builder header(title: string) {
    Text(title)
  }

  build() {
    Column({ space: 8 }) {
      Row() {
        Text(this.message)
          .fontSize(50)
      }
      if (this.message) {
        this.header('x')
      }
    }
  }
}

@Component export struct Badge {
  build() {
  }
}

@Builder function footer() {
  Row() {
  }
}
class Store {
  constructor(name: string) {
  }
}
";
    assert_eq!(
        outline("ets", text),
        [
            ("Index".into(), "type", None),
            ("aboutToAppear".into(), "method", Some("Index".into())),
            ("header".into(), "method", Some("Index".into())),
            ("build".into(), "method", Some("Index".into())),
            ("Badge".into(), "type", None),
            ("build".into(), "method", Some("Badge".into())),
            ("footer".into(), "function", None),
            ("Store".into(), "type", None),
            ("constructor".into(), "method", Some("Store".into())),
        ]
    );
    assert_eq!(
        names(
            "java",
            "class A {\n  @Override public void run() {\n  }\n}\n"
        ),
        ["A", "run"]
    );
    assert_eq!(
        names("kt", "@Serializable data class User(val id: Int)\n"),
        ["User"]
    );
}

#[test]
fn wechat_mini_program_files() {
    let wxs = "var format = function (n) {\n  return n;\n};\nfunction pad(n) {}\nmodule.exports = { format: format };\n";
    assert_eq!(names("wxs", wxs), ["format", "pad"]);
    assert!(names("wxss", ".title {\n  font-size: 32rpx;\n}\n").is_empty());
}

#[test]
fn c_typedefs_globals_and_functions() {
    let c = "\
typedef enum
{
    STATE_IDLE = 0,
    STATE_RUN,
} app_state_t;

typedef struct {
    uint8_t  buf[64];
    struct node *next;
} uart_ctx_t;

static struct {
    int count;
} s_stats;

struct node;
struct node {
    struct node *next;
};
typedef void (*uart_cb_t)(uint8_t);
typedef unsigned char u8;
uint32_t g_tick;
extern volatile uint32_t g_ticks;
uint8_t *p_buf;
static const char *names[] = { \"a\" };
__attribute__((weak)) void SysTick_Handler(void)
{
}
static void
uart_send(const uint8_t *data, uint16_t size)
{
    uart_ctx_t cfg = {0};
    return;
}
void prototype(void);
";
    assert_eq!(
        outline("c", c),
        [
            ("app_state_t".into(), "type", None),
            ("uart_ctx_t".into(), "type", None),
            ("s_stats".into(), "variable", None),
            ("node".into(), "type", None),
            ("uart_cb_t".into(), "type", None),
            ("u8".into(), "type", None),
            ("g_tick".into(), "variable", None),
            ("g_ticks".into(), "variable", None),
            ("p_buf".into(), "variable", None),
            ("names".into(), "variable", None),
            ("SysTick_Handler".into(), "function", None),
            ("uart_send".into(), "function", None),
        ]
    );
}

#[test]
fn cpp_header_members_with_wrapped_signatures_and_inline_bodies() {
    let text = r"namespace example {
class Conversion {
public:
    void set_destination(int id) { destination = id; }
    void add(const std::vector<Location>& rows,
             const std::vector<unsigned>& limits) {
        record(rows, limits);
    }
    const std::pair<int, int>& destination_at(
            unsigned row)
            const {
        return lookup(row);
    }
    int count() const
    {
        return destination;
    }
    void declaration(const std::vector<Location>& rows,
                     unsigned limit);
};
}
";
    for extension in ["h", "hpp"] {
        assert_eq!(
            outline(extension, text),
            [
                ("example".into(), "module", None),
                ("Conversion".into(), "type", None),
                (
                    "set_destination".into(),
                    "method",
                    Some("Conversion".into())
                ),
                ("add".into(), "method", Some("Conversion".into())),
                ("destination_at".into(), "method", Some("Conversion".into())),
                ("count".into(), "method", Some("Conversion".into())),
            ]
        );
    }
    let found = document_outline("x.h", text).symbols;
    // Winc nests by indentation, and this header does not indent its class.
    assert_eq!((found[3].line, found[3].depth), (5, 1));
}

#[test]
fn cpp_members_with_constructors_comments_defaults_and_trailing_parts() {
    let text = r#"class Store {
public:
    explicit Store(int size,
                   int limit) : size_(size), limit_{limit} {
        Guard guard(size,
                    limit);
        if (size &&
            limit) {
        }
    }
    Store(const Store& other,
          int limit) {
        copy(other);
    }
    Store(Store&&) = delete;
    Store(int size);
    ~Store() { release(); }
    void commented(int first,  // the first; isn't checked
                   int second /* (unbalanced */) {
    }
    void defaulted(const std::string& name = "x;{",
                   int limit = compute(1)) {
    }
    [[nodiscard]] int attributed(int first,
                                 int second) const {
    }
    auto trailing(int first,
                  int second) -> std::vector<int> {
    }
    void guarded(int first,
                 int second) noexcept(true) override {
    }
    void optional(std::vector<int> values = {});
    int field(1), other(2);
};
namespace tools {
    void indented(int first,
                  int second) {
    }
    helper(int first,
           int second) {
    }
}
"#;
    for extension in ["h", "hpp"] {
        assert_eq!(
            names(extension, text),
            [
                "Store",
                "Store",
                "Store",
                "~Store",
                "commented",
                "defaulted",
                "attributed",
                "trailing",
                "guarded",
                "tools",
                "indented",
            ]
        );
    }
    let found = document_outline("x.hpp", text).symbols;
    assert!(found[1..9]
        .iter()
        .all(|symbol| symbol.kind == OutlineSymbolKind::Method));
    assert_eq!((found[1].line, found[3].line), (3, 17));
    let long = format!(
        "class A {{\n    void f(int a,{}\n           int b) {{\n    }}\n}};\n",
        "\n".repeat(20)
    );
    assert_eq!(names("hpp", &long), ["A"]);
}

#[test]
fn lua_long_brackets_hide_their_lines() {
    let text = concat!(
        "--[[\nfor var=exp1,exp2,exp3 do\nend\nvar runs from exp1 to exp2\nlocal hidden = 1\n--]]\n",
        "function get5x(x)\n    return 5 * x\nend\n",
        "local text = [==[\nfunction inside()\n]] not closed yet\n]==]\n",
        "local a = [[closed on the same line]] local b = 2\n",
        "--[[ closed on the same line ]]\nfunction after()\nend\n",
    );
    assert_eq!(names("lua", text), ["get5x", "after"]);
    let text = concat!(
        "local s = find(\"[[\", '\\'[[')\nfunction quoted()\nend\n",
        "-- see how [[ is written\nfunction commented()\nend\n",
    );
    assert_eq!(names("lua", text), ["quoted", "commented"]);
}

#[test]
fn latex_sections_nest_by_their_level() {
    let text = "\\section{Intro}\n% \\section{Old}\n\\subsection*{Why \\emph{now}}\n\\section[Short]{Method}\n";
    let symbols = document_outline("paper.tex", text).symbols;
    let rows: Vec<_> = symbols
        .iter()
        .map(|symbol| (symbol.name.as_str(), symbol.line, symbol.depth))
        .collect();
    assert_eq!(
        rows,
        [("Intro", 1, 0), ("Why \\emph{now}", 3, 1), ("Method", 4, 0)]
    );
}

#[test]
fn long_unicode_headings_have_bounded_labels_and_containers() {
    let text = format!("# {}\n{}", "标题".repeat(1_000), "## Usage\n".repeat(100));
    let outline = document_outline("guide.md", &text);
    assert_eq!(outline.symbols.len(), 101);
    assert!(!outline.truncated);
    let heading = &outline.symbols[0].name;
    assert!(heading.len() <= MAX_LABEL_BYTES);
    assert!(heading.ends_with('…'));
    for child in &outline.symbols[1..] {
        assert_eq!(child.container.as_ref(), Some(heading));
        assert_eq!(child.name, "Usage");
    }
}

#[test]
fn crlf_text_fences_and_long_files() {
    let text = "# One\r\n~~~\r\n```\r\n# code\r\n~~~\r\n## Two\r\n";
    let found = document_outline("C:\\docs\\README.MD", text).symbols;
    let rows: Vec<_> = found
        .iter()
        .map(|symbol| (symbol.name.as_str(), symbol.line, symbol.depth))
        .collect();
    assert_eq!(rows, [("One", 1, 0), ("Two", 6, 1)]);

    let long = "fn a() {}\n".repeat(MAX_OUTLINE_SYMBOLS + 1);
    let outline = document_outline("x.rs", &long);
    assert_eq!(outline.symbols.len(), MAX_OUTLINE_SYMBOLS);
    assert!(outline.truncated);
    assert_eq!(
        document_outline("notes", "fn a() {}"),
        DocumentOutline::default()
    );
}
