// Stand-in web views for the native desktop fixture (`browserApp.tsx`): the
// headless test host shows no web pages, so each page's view is a fake that
// loads, evaluates and takes input the way `WebViewRef` does, and posts what
// it did to the test as `openbitfun.fakeBrowser`.
import { host } from "nsh";
import { installBrowserViewDriver, type BrowserInput, type BrowserPageEvents } from "../../src/browserStore";

function titleOf(url: string): string {
  return `Fake ${url.replace(/^https?:\/\//, "").replace(/\/$/, "")}`;
}

installBrowserViewDriver({
  inputAvailable: true,
  createHandle(label: string, initialUrl: string, events: BrowserPageEvents) {
    let history = [initialUrl];
    let index = 0;
    let hung = false;
    const facts = (loading: boolean) => ({
      url: history[index],
      title: loading ? "" : titleOf(history[index]),
      loading,
      canGoBack: index > 0,
      canGoForward: index < history.length - 1,
    });
    const visit = () => {
      events.loadStart(facts(true));
      setTimeout(() => events.load(facts(false)), 0);
    };
    const report = (action: string, data: Record<string, unknown> = {}) =>
      host.post("openbitfun.fakeBrowser", { label, action, ...data });
    report("created");
    // A page can change its own location without starting another load.
    host.on<{ label: string; url: string; title?: string; canGoBack?: boolean | null; canGoForward?: boolean | null }>(
      "openbitfun.fakeLocation",
      change => {
        if (change.label !== label) return;
        history[index] = change.url;
        if (typeof change.title === "string") fakeTitle = change.title;
        if (change.canGoBack !== undefined) fakeNavBack = change.canGoBack;
        if (change.canGoForward !== undefined) fakeNavForward = change.canGoForward;
        events.message("openbitfun:location-change");
      },
    );
    host.on<{ label: string; message: string; code?: string }>(
      "openbitfun.fakeError",
      error => {
        if (error.label !== label) return;
        events.error(error);
      },
    );
    host.on<{ label: string; url: string; navigation?: boolean }>("openbitfun.fakeDownload", event => {
      if (event.label !== label) return;
      if (event.navigation) events.loadStart({ ...facts(true), url: event.url });
      else events.download(event.url);
    });
    let fakeTitle = "";
    let fakeNavBack: boolean | null = null;
    let fakeNavForward: boolean | null = null;
    setTimeout(visit, 0);
    return {
      load: ({ src }) => {
        history = [...history.slice(0, index + 1), src];
        index = history.length - 1;
        fakeTitle = "";
        fakeNavBack = null;
        fakeNavForward = null;
        report("load", { src });
        visit();
      },
      reload: () => {
        report("reload");
        visit();
      },
      goBack: () => {
        report("goBack");
        if (index > 0) index -= 1;
        visit();
      },
      goForward: () => {
        report("goForward");
        if (index < history.length - 1) index += 1;
        visit();
      },
      stopLoading: () => report("stop"),
      evaluate: async (script, options) => {
        report("evaluate", { script, timeout: options?.timeout });
        if (script === "window.location.href") return { value: history[index] };
        if (script.includes("href: window.location.href")) {
          return {
            value: {
              href: history[index],
              title: fakeTitle || titleOf(history[index]),
              canGoBack: fakeNavBack,
              canGoForward: fakeNavForward,
            },
          };
        }
        if (script.includes("pinPage")) hung = true;
        if (hung) {
          // A synchronous loop pinned this page's main thread; nothing answers
          // until the web view is recreated (#4394).
          return new Promise((_, reject) => {
            setTimeout(
              () => reject(Object.assign(new Error("the page did not answer"), { code: "ETIMEDOUT" })),
              options?.timeout ?? 0,
            );
          });
        }
        if (script.includes("__openbitfunPicker")) {
          return { value: { tagName: "button", path: "main > button.primary", text: "Sign in", url: history[index] } };
        }
        if (script.includes("throw")) throw Object.assign(new Error("boom"), { code: "ERR_NSH_WEBVIEW_SCRIPT" });
        if (script.includes("pendingEvaluation")) return new Promise<never>(() => {});
        if (script.includes("document.title")) return { value: fakeTitle || titleOf(history[index]) };
        return { value: true };
      },
      injectJavaScript: (script: string) => {
        report("inject", { script });
        if (script.includes("history.back()") && index > 0) {
          index -= 1;
          visit();
        }
      },
      sendInput: (input: BrowserInput) => report("input", { input }),
    };
  },
});

