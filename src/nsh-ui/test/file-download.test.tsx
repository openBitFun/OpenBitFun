import { expect, test } from "nsh/test";
import { backendConnection, installBackendConnection } from "../src/bridge";
import { exportWorkspaceBinary, PreviewTooLarge, readWorkspaceBinaryPreview, workspaceBinaryHash } from "../src/workspaceBinaryFile";

type Request = Record<string, unknown>;
const source = { filePath: "/build/out.dmg", workspaceId: "ssh" };
const file = { fileName: "out.dmg", title: "Download", mimeType: "application/octet-stream" };
const route = { target: "builder", requireFleet: true };

type Answer = (command: string, request: Request) => unknown;

async function onOwner<T>(answer: Answer, run: () => Promise<T>) {
  const previous = backendConnection();
  const requests: Array<{ command: string; request: Request }> = [];
  installBackendConnection({
    ...previous,
    kind: "websocket",
    ready: async () => ({ platform: null, version: null, dataDir: null }),
    fleet: () => ({ deviceId: "entry", protocol: 1, cursorState: {} }),
    async invoke(command, args) {
      if (command !== "fleet_call") throw new Error("Unexpected local call");
      const call = args?.request as { target: string; command: string; args: { request: Request } };
      if (call.target !== "builder") throw new Error("Wrong owner");
      requests.push({ command: call.command, request: call.args.request });
      return answer(call.command, call.args.request);
    },
  });
  try {
    return { requests, result: await run(), error: undefined };
  } catch (error) {
    return { requests, result: undefined, error };
  } finally {
    installBackendConnection(previous);
  }
}

async function transfer(answer: Answer, signal?: AbortSignal) {
  const progress: number[][] = [];
  const parts: string[] = [];
  const { requests, result, error } = await onOwner(answer, () =>
    exportWorkspaceBinary(source, route, file, async ({ size, read }) => {
      for (let i = 0; i < size;) {
        const part = await read(i);
        parts.push(part.base64);
        i = part.next;
      }
      return "started";
    }, (done, total) => progress.push([done, total]), signal));
  return { requests, parts, progress, result: result ?? String(error) };
}

const first = { targetSizeVerified: true, offset: 0, chunkSize: 2, totalSize: 4, revision: "one", contentBase64: "YWI=", eof: false };
const last = { ...first, offset: 2, contentBase64: "Y2Q=", eof: true };

test("controller export pulls bounded ranges on the same owner, including the source revision", async () => {
  const { requests, parts, progress, result } = await transfer((_, request) => request.offset === 0 ? first : last);
  expect(result).toBe("started");
  expect(requests.map(c => c.command)).toEqual(["read_file_chunk", "read_file_chunk"]);
  expect(requests[0].request).toMatchObject({ ...source, offset: 0, limit: 1024 * 1024 });
  expect(requests[1].request).toMatchObject({ ...source, offset: 2, expectedRevision: "one" });
  expect(parts).toEqual(["YWI=", "Y2Q="]);
  expect(progress).toEqual([[0, 4], [2, 4], [4, 4]]);
});

test("a large download never falls back to whole-file reads after a failure", async () => {
  const { requests, progress, result } = await transfer((_, request) => {
    if (request.offset === 0) return { ...first, totalSize: 107_405_803 };
    throw new Error("entry_lost");
  });
  expect(requests.map(c => c.command)).toEqual(["read_file_chunk", "read_file_chunk"]);
  expect(progress.at(-1)).toEqual([2, 107_405_803]);
  expect(result).toContain("entry_lost");
});

test("cancelling a stalled range releases the destination before the peer responds", async () => {
  const abort = new AbortController();
  const { parts, requests, result } = await transfer((_, request) => {
    if (!request.offset) return first;
    abort.abort();
    return new Promise(() => {});
  }, abort.signal);
  expect(result).toContain("Transfer cancelled");
  expect(parts).toEqual(["YWI="]);
  expect(requests).toHaveLength(2);
});

test("a changed, stalled, or truncated file is never offered to the destination as complete", async () => {
  for (const change of [
    { revision: "two" }, { eof: false }, { offset: 0 }, { totalSize: 5 },
    { chunkSize: 0, contentBase64: "", eof: false }, { contentBase64: "Yw==" },
  ]) {
    const { requests, parts, result } = await transfer((_, request) =>
      request.offset === 0 ? first : { ...last, ...change });
    expect(result).not.toBe("started");
    expect(parts).toEqual(["YWI="]);
    expect(requests).toHaveLength(2);
  }
});

test("only a confirmed legacy owner can return a known-small whole file", async () => {
  for (const size of [4, 107_405_803, undefined]) {
    const { requests, parts, result } = await transfer(command => {
      if (command === "read_file_chunk") throw new Error("unknown command: read_file_chunk");
      if (command === "get_file_metadata") return { size };
      return "YWJjZA==";
    });
    expect(requests[1].request).toEqual({ path: source.filePath, workspaceId: source.workspaceId });
    expect(requests.some(c => c.command === "read_file_content")).toBe(size === 4);
    expect(result === "started").toBe(size === 4);
    expect(parts).toEqual(size === 4 ? ["YWJjZA=="] : []);
  }
  const refusal = await transfer(() => { throw new Error("permission denied"); });
  expect(refusal.requests).toHaveLength(1);
  expect(refusal.result).toContain("permission denied");
  const link = await transfer(command => {
    if (command === "read_file_chunk") throw new Error("unknown command: read_file_chunk");
    return { size: 4, isSymlink: true, isFile: false };
  });
  expect(link.requests.map(c => c.command)).toEqual(["read_file_chunk", "get_file_metadata"]);
});

test("an old peer cannot publish a symlink prefix as a complete download", async () => {
  for (const link of [true, false]) {
    const { requests, result, parts } = await transfer(command => {
      if (command === "get_file_metadata") return { size: 2, isSymlink: link, isFile: !link };
      return { ...first, targetSizeVerified: undefined, totalSize: 2, eof: true };
    });
    expect(requests.map(c => c.command)).toEqual(["read_file_chunk", "get_file_metadata"]);
    expect(result === "started").toBe(!link);
    expect(parts).toEqual(link ? [] : ["YWI="]);
  }
});

test("a legacy download refuses missing files and directories before requesting bytes", async () => {
  for (const meta of [{ isFile: false, isSymlink: false }, { isDir: true }, { isDirectory: true }]) {
    const { requests, result } = await transfer(command => {
      if (command === "read_file_chunk") throw new Error("unknown command: read_file_chunk");
      return { ...meta, size: 0 };
    });
    expect(requests.map(c => c.command)).toEqual(["read_file_chunk", "get_file_metadata"]);
    expect(result).not.toBe("started");
  }
});

const preview = () => readWorkspaceBinaryPreview(source, route);

test("PDF overwrite checks distinguish a missing remote destination from a directory or oversized file", async () => {
  const hash = () => workspaceBinaryHash({ deviceId: "builder", workspaceId: "ssh" }, "/repo/review.pdf", 32 * 1024 * 1024);
  const missing = await onOwner(() => ({ isRemote: true, isFile: false, isSymlink: false, size: 0 }), hash);
  expect(missing.result).toBe("");
  expect(missing.requests).toHaveLength(1);
  const directory = await onOwner(() => ({ isDir: true, size: 0 }), hash);
  expect(String(directory.error)).toContain("destination-is-directory");
  const large = await onOwner(() => ({ size: 63 * 1024 * 1024 }), hash);
  expect(String(large.error)).toContain("pdf-too-large");
  expect(large.requests).toHaveLength(1);
  const denied = await onOwner(() => { throw new Error("permission denied"); }, hash);
  expect(String(denied.error)).toContain("permission denied");
  expect(denied.requests).toHaveLength(1);
});

test("losing the connection after metadata never sends file contents over the replacement connection", async () => {
  let reads = 0;
  const { requests, error } = await onOwner(() => {
    installBackendConnection({ ...backendConnection(), async invoke() {
      reads++;
      throw new Error("Unexpected request after reconnect");
    } });
    return { size: 4 };
  }, preview);
  expect(requests.map(call => call.command)).toEqual(["get_file_metadata"]);
  expect(reads).toBe(0);
  expect(String(error)).toContain("entry_lost");
});

test("a preview crossing 32 MiB on the wire joins aligned ranges and a padded tail on the original owner", async () => {
  const size = 24 * 1024 * 1024 + 1;
  const block = "YWJj".repeat(512 * 1024);
  const { result, requests, error } = await onOwner((command, request) => {
    if (command === "get_file_metadata") return { size };
    if (command !== "read_file_chunk") throw new Error("Unexpected whole-file read");
    const offset = Number(request.offset);
    const chunkSize = Math.min(Number(request.limit), size - offset);
    return { ...first, offset, chunkSize, totalSize: size, contentBase64: chunkSize === 1 ? "ZA==" : block,
      eof: offset + chunkSize === size };
  }, preview);
  expect(error).toBe(undefined);
  expect(result?.length).toBe(Math.ceil(size / 3) * 4);
  expect(result?.slice(-8)).toBe("YWJjZA==");
  expect(requests[0].request).toEqual({ workspaceId: "ssh", path: source.filePath });
  expect(requests[1].request).toMatchObject({ ...source, offset: 0 });
  expect(requests.at(-1)?.request).toMatchObject({ ...source, offset: size - 1, expectedRevision: "one" });
  expect(requests.some(call => call.command === "read_file_content")).toBe(false);
});

test("unknown sizes and symlink lengths only allow bounded, verified previews", async () => {
  for (const meta of [{}, { size: -1 }, { size: 0, isRemote: true, isFile: true }, { size: 2, isSymlink: true, isFile: false }]) {
    const { requests, error } = await onOwner(command => command === "get_file_metadata" ? meta
      : { ...first, totalSize: 63 * 1024 * 1024 }, preview);
    expect(error instanceof PreviewTooLarge).toBe(true);
    expect(requests.map(call => call.command)).toEqual(["get_file_metadata", "read_file_chunk"]);
  }
  const oversized = await onOwner(() => ({ size: 32 * 1024 * 1024 + 1 }), preview);
  expect(oversized.error instanceof PreviewTooLarge).toBe(true);
  expect(oversized.requests).toHaveLength(1);
});

test("a stale small stat can recover via ranges, without retrying permission failures", async () => {
  for (const reason of [
    "FILE_CONTENT_TOO_LARGE: File exceeds 10485760 bytes",
    "response_too_large: backend command `read_file_content` returned 88055846 bytes",
    "permission denied",
  ]) {
    const { requests, result, error } = await onOwner(command => {
      if (command === "get_file_metadata") return { size: 1 };
      if (command === "read_file_content") throw new Error(reason);
      return { ...first, totalSize: 2, eof: true };
    }, preview);
    if (reason === "permission denied") {
      expect(requests).toHaveLength(2);
      expect(String(error)).toContain(reason);
    } else {
      expect(requests.map(call => call.command)).toEqual(["get_file_metadata", "read_file_content", "read_file_chunk"]);
      expect(result).toBe("YWI=");
    }
  }
});

test("a legacy peer, revision change or padded intermediate chunk never triggers a whole-file fallback", async () => {
  for (const failure of ["legacy", "changed", "padding"]) {
    const { requests, error } = await onOwner((command, request) => {
      if (command === "get_file_metadata") return { size: 32 * 1024 * 1024 };
      if (failure === "legacy") throw new Error("unknown command: read_file_chunk");
      if (failure === "padding") return first;
      return request.offset === 0 ? { ...first, chunkSize: 3, contentBase64: "YWJj" }
        : { ...last, offset: 3, chunkSize: 1, contentBase64: "ZA==", revision: "two" };
    }, preview);
    expect(Boolean(error)).toBe(true);
    expect(requests.some(call => call.command === "read_file_content")).toBe(false);
    expect(requests).toHaveLength(failure === "changed" ? 3 : 2);
  }
});
