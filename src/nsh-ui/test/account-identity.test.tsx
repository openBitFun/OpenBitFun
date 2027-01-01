// The account identity projection (wave 23): every surface shows the
// backend's `account_identity` (the email for an email account, the GitHub
// login for a GitHub account) and nothing else: never the identity service's
// internal `user-<hash>` handle, never the directory's account id.

import { expect, open, test } from "nsh/test";
import { backendConnection, installBackendConnection } from "../src/bridge";
import {
  accountIdentity, accountStatus, githubAuthFlow, isAccountSignedIn, loadAccountState,
  onAccountAuthChanged, pollGitHubSignIn, signOutAccount,
} from "../src/homeStore";
import { loadSubmissions, submissionsSignInRequired } from "../src/miniAppMarketStore";
import { createBackend, fleetDeviceRow, fleetObpHost } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };
const HANDLE = "user-87b544d554494ceaa50e23d89550a954";
const EMAIL_IDENTITY = { provider: "email", accountId: "email-7", displayName: "me@example.com", initial: "M" };
const GITHUB_IDENTITY = { provider: "github", accountId: "42", displayName: "octocat", initial: "O" };

function identityHost(identity: Record<string, unknown> | null) {
  const base = createBackend();
  const invoke = base.handlers["openbitfun.invoke"];
  base.handlers["openbitfun.invoke"] = (data: unknown) => {
    const action = ((data ?? {}) as { action?: string }).action ?? "";
    if (action === "account_status") {
      return { ok: true, value: identity ? { logged_in: true, user_id: identity.accountId } : { logged_in: false, user_id: null }, transport: "dev" };
    }
    if (action === "account_identity") return { ok: true, value: identity, transport: "dev" };
    return invoke(data);
  };
  return base;
}

function noHandle(texts: string[]): boolean {
  return !texts.some(text => text.includes(HANDLE) || text.includes("email-7") || text.includes("@user-"));
}

test("the sidebar account row shows the email and its initial", async () => {
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: identityHost(EMAIL_IDENTITY).handlers } });
  await app.waitFor("label:account-row >> text:me@example.com");
  expect(app.shows("label:account-row >> text:M")).toBe(true);
  expect(noHandle(app.texts())).toBe(true);
});

test("a GitHub account shows its login through the same projection", async () => {
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: identityHost(GITHUB_IDENTITY).handlers } });
  await app.waitFor("label:account-row >> text:octocat");
  expect(app.shows("label:account-row >> text:O")).toBe(true);
  expect(app.texts().some(text => text.includes("@octocat"))).toBe(false);
});

test("a delayed Settings identity read cannot sign the UI back in after logout", async () => {
  const backend = identityHost(EMAIL_IDENTITY);
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: { revision: 1, full: true, devices: [fleetDeviceRow("dev-a", "MacBook", [])], removedDeviceIds: [] },
  });
  const send = host.handlers["openbitfun.obpSend"];
  let delay = false;
  let signedOut = false;
  const delayed: string[] = [];
  host.handlers["openbitfun.obpSend"] = data => {
    const frame = JSON.parse((data as { frame: string }).frame);
    const command = frame.params?.command;
    const reply = (result: unknown) => [JSON.stringify({ jsonrpc: "2.0", id: frame.id, result })];
    if (command === "account_logout") {
      signedOut = true;
      return reply(null);
    }
    if (signedOut && command === "account_status") return reply({ logged_in: false });
    if (signedOut && command === "account_identity") return reply(null);
    if (delay && command === "account_identity") {
      delayed.push(...send(data) as string[]);
      return [];
    }
    return send(data);
  };
  const app = await open("./fixtures/obpApp.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await app.waitFor("label:account-row >> text:me@example.com");
  delay = true;
  await app.press("Settings");
  await app.press("nav-settings-page-profile");
  await app.waitUntil(() => delayed.length > 0);
  await app.press("settings-account-manage");
  await app.press("account-auth-sign-out");
  await app.waitFor("account-auth-continue");
  await app.host.send("openbitfun.obpFrames", delayed);
  expect(app.shows("account-auth-sign-out")).toBe(false);
  expect(app.shows("account-auth-continue")).toBe(true);
});

test("a Settings read overlapping a login event still notifies sign-in listeners", async () => {
  const original = backendConnection();
  const initialStatus = accountStatus();
  const initialIdentity = accountIdentity();
  const notifications: boolean[] = [];
  const release: Array<() => void> = [];
  let finishLogout!: () => void;
  let signedIn = false;
  let offline = false;
  let publish!: () => void;
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  installBackendConnection({
    kind: "websocket", ready: async () => ({ version: "2.0", platform: "linux", dataDir: null }),
    state: () => "connected", error: () => "", lastSeq: () => null,
    subscribe: listener => {
      publish = () => listener([{ event: "account://login-state", payload: {} }]);
      return () => {};
    },
    invoke: async command => {
      if (offline) throw new Error("Disconnected");
      if (command === "account_logout") return new Promise(resolve => { finishLogout = () => resolve(null); });
      if (command === "account_status") return { logged_in: signedIn };
      if (command === "account_identity") {
        if (!signedIn) return null;
        return new Promise(resolve => release.push(() => resolve(EMAIL_IDENTITY)));
      }
      throw new Error(command);
    },
  });
  const unsubscribe = onAccountAuthChanged(value => notifications.push(value));
  try {
    await loadAccountState();
    signedIn = true;
    publish();
    const settingsRead = loadAccountState();
    expect(release).toHaveLength(2);
    release[0]();
    await settle();
    release[1]();
    await settingsRead;
    expect(isAccountSignedIn()).toBe(true);
    expect(notifications).toEqual([true]);

    // A replacement connection cannot inherit the previous event, even if
    // its own first read fails. It can still handle the next sign-in.
    publish();
    expect(release).toHaveLength(3);
    const logout = signOutAccount();
    installBackendConnection({ ...backendConnection() });
    offline = true;
    await loadAccountState();
    release[2]();
    await settle();
    expect(notifications).toEqual([true]);
    expect(isAccountSignedIn()).toBe(false);
    offline = false;
    publish();
    finishLogout();
    await logout;
    release[3]();
    await settle();
    expect(isAccountSignedIn()).toBe(true);
    expect(notifications).toEqual([true, true]);
  } finally {
    unsubscribe();
    accountIdentity.set(initialIdentity);
    accountStatus.set(initialStatus);
    installBackendConnection(original);
  }
});

test("Settings › Account names the account by the projection", async () => {
  const backend = identityHost(EMAIL_IDENTITY);
  const host = fleetObpHost(backend, {
    fleet: { protocol: 1, cursorState: {}, deviceId: "dev-a" },
    navigator: {
      revision: 1,
      full: true,
      devices: [fleetDeviceRow("dev-a", "MacBook", [])],
      removedDeviceIds: [],
      totals: { running: 0, waiting: 0, unread: 0 },
    },
  });
  const app = await open("./fixtures/settingsApp.tsx", { ...DESKTOP, host: { handlers: host.handlers } });
  await app.press("nav-settings-page-profile");
  await app.waitFor("text:Signed in as me@example.com");
  expect(noHandle(app.texts())).toBe(true);
});

for (const consumer of ["GitHub sign-in", "market submissions"]) {
  test(consumer + " waits for the newest overlapping account read", async () => {
    const original = backendConnection();
    const initialStatus = accountStatus();
    const initialIdentity = accountIdentity();
    const initialFlow = githubAuthFlow();
    accountStatus.set({ loggedIn: false, userId: null });
    accountIdentity.set(null);
    const notifications: boolean[] = [];
    const release: Array<() => void> = [];
    const settle = () => new Promise(resolve => setTimeout(resolve, 0));
    let fetched = false;
    let publish!: () => void;
    installBackendConnection({
      kind: "websocket", ready: async () => ({ version: "2.0", platform: "linux", dataDir: null }),
      state: () => "connected", error: () => "", lastSeq: () => null,
      subscribe: listener => {
        publish = () => listener([{ event: "account://login-state", payload: {} }]);
        return () => {};
      },
      invoke: async command => {
        if (command === "account_github_poll") return { status: "authorized" };
        if (command === "account_status") return { logged_in: true };
        if (command === "account_identity") return new Promise(resolve => release.push(() => resolve(GITHUB_IDENTITY)));
        if (command === "miniapp_market_list_submissions") { fetched = true; return []; }
        throw new Error(command);
      },
    });
    const unsubscribe = onAccountAuthChanged(value => { if (value) notifications.push(isAccountSignedIn()); });
    try {
      const signIn = consumer === "GitHub sign-in";
      if (signIn) githubAuthFlow.set({
        userCode: "", verificationUri: "", deviceCode: "d", transactionId: "", intervalSeconds: 5, status: "pending",
      });
      const first = signIn ? pollGitHubSignIn({ silent: true }) : loadSubmissions();
      await settle();
      expect(release).toHaveLength(1);
      const second = signIn ? loadAccountState() : publish();
      expect(release).toHaveLength(2);
      release[0]();
      await settle();
      release[1]();
      await second;
      await first;
      expect(notifications).toEqual([true]);
      if (!signIn) {
        expect(submissionsSignInRequired()).toBe(false);
        expect(fetched).toBe(true);
      }
    } finally {
      unsubscribe();
      accountIdentity.set(initialIdentity);
      accountStatus.set(initialStatus);
      githubAuthFlow.set(initialFlow);
      installBackendConnection(original);
    }
  });
}
