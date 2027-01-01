import { pinnedFileRoute } from "./api";
import { invokeCommand, type InvokeCommandOptions } from "./bridge";
import type { WorkspaceKey } from "./fleetTypes";
import { HostCommandUnavailableError } from "./hostCommands";
import { tr } from "./i18n";
import { MEDIA_PREVIEW_LIMIT_BYTES } from "./mediaFormats";
import { isFileContentTooLarge } from "./shared/errorUtils";
import type { WindowShell } from "./windowShell";

// Each base64 slice represents 768 KiB, below the host's 3 MiB chunk limit.
const CHUNK_BASE64 = 1024 * 1024;
type UploadStatus = { transferId: string; totalBytes: number; nextOffset: number; completed: boolean };

export function isWorkspaceFileMissing(error: unknown): boolean {
  return /no such file|\bos error 2\b(?!\d)|\benoent\b|\b(?:file|path) (?:not found|does not exist)\b/i.test(String(error));
}

function bytesInBase64(base64: string) {
  return base64.length / 4 * 3 - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);
}

type FileChunk = {
  targetSizeVerified?: boolean;
  offset: number; totalSize: number; chunkSize: number; revision: string; contentBase64: string; eof: boolean;
};

type BinarySource = { filePath: string; workspaceId?: string; remoteConnectionId?: string; workspacePath?: string };
// Leave room for base64 and the envelope on peers with 16 MiB frames.
const SINGLE_BASE64_BYTES = 10 * 1024 * 1024;
const incomplete = () => new Error(tr("files.downloadIncomplete"));

class UnavailableFile extends Error {
  constructor(readonly kind: "directory" | "missing" | "other") { super(tr("files.downloadUnavailable")); }
}

/** Pin the source and validate the same range contract for previews and exports. */
function binaryReader(source: BinarySource, options?: InvokeCommandOptions, signal?: AbortSignal) {
  const route = pinnedFileRoute(options);
  // A stalled OBP reply must not hold the local share file open after Stop.
  // The outstanding call is read-only, so any late reply can be discarded.
  async function readOwner<T>(command: string, request: Record<string, unknown>): Promise<T> {
    if (!signal) return invokeCommand<T>(command, request, route);
    if (signal.aborted) throw new Error("Transfer cancelled");
    let stop!: () => void;
    const abort = new Promise<never>((_, reject) => {
      stop = () => reject(new Error("Transfer cancelled"));
    });
    signal.addEventListener("abort", stop);
    try {
      return await Promise.race([invokeCommand<T>(command, request, route), abort]);
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }
  async function stat() {
    const { filePath: path, ...scope } = source;
    const meta = await readOwner<{
      size?: number; isDir?: boolean; isDirectory?: boolean; isFile?: boolean; isSymlink?: boolean; isRemote?: boolean;
    }>("get_file_metadata", { path, ...scope });
    // Older shell workspaces may return the length of the symlink itself.
    if (meta?.isSymlink && !meta.isFile) return undefined;
    if (meta?.isDir || meta?.isDirectory) throw new UnavailableFile("directory");
    if (meta?.isFile === false) {
      // Remote owners report a missing path as a negative stat, local owners throw.
      throw new UnavailableFile(meta.isRemote && meta.isSymlink === false ? "missing" : "other");
    }
    // Older SFTP metadata maps a missing size attribute to zero. Only a
    // verified range can distinguish an empty file from an unknown length.
    if (meta?.isRemote && meta.size === 0) return undefined;
    return typeof meta?.size === "number" && Number.isSafeInteger(meta.size) && meta.size >= 0 ? meta.size : undefined;
  }
  async function ranges(limit: number) {
    const range = (offset: number, expectedRevision?: string) => readOwner<FileChunk>(
      "read_file_chunk", { ...source, offset, limit, expectedRevision },
    );
    let first: FileChunk;
    try {
      first = await range(0);
    } catch (error) {
      if (error instanceof HostCommandUnavailableError && error.command === "read_file_chunk") return null;
      throw error;
    }
    if (!first) throw incomplete();
    const { totalSize: size, revision } = first;
    if (!Number.isSafeInteger(size) || size < 0 || typeof revision !== "string" || !revision.trim()) throw incomplete();
    const checked = (chunk: FileChunk, offset: number) => {
      const count = chunk?.chunkSize;
      const next = offset + count;
      if (chunk?.offset !== offset || chunk.totalSize !== size || chunk.revision !== revision ||
          !Number.isSafeInteger(count) || count < 0 || count > limit || (count === 0 && size !== 0) ||
          next > size || chunk.eof !== (next === size) || typeof chunk.contentBase64 !== "string" ||
          bytesInBase64(chunk.contentBase64) !== count) throw incomplete();
      return { next, base64: chunk.contentBase64 };
    };
    const start = checked(first, 0);
    if (first.targetSizeVerified !== true && await stat() !== size) throw incomplete();
    return {
      size,
      async read(offset: number) {
        return offset === 0 ? start : checked(await range(offset, revision), offset);
      },
    };
  }
  const whole = (maxBytes = SINGLE_BASE64_BYTES) => readOwner<string>("read_file_content", {
    ...source, encoding: "base64", maxBytes: Math.min(maxBytes, SINGLE_BASE64_BYTES),
  });
  return { stat, ranges, whole };
}

export class PreviewTooLarge extends Error {
  constructor(readonly size: number) { super(tr("files.contentTooLarge")); }
}

/** Only a known-small file can use a single reply. A stale stat may still
 * race a write, in which case the owner rejects it and we probe a range. */
export async function readWorkspaceBinaryPreview(
  source: BinarySource, route?: InvokeCommandOptions,
  { maxBytes = MEDIA_PREVIEW_LIMIT_BYTES, current }: { maxBytes?: number; current?: () => boolean } = {},
): Promise<string> {
  const reader = binaryReader(source, route);
  const checkSize = (size: number) => { if (size > maxBytes) throw new PreviewTooLarge(size); };
  const checkCurrent = () => { if (current && !current()) throw new Error("Transfer cancelled"); };
  let size: number | undefined;
  try {
    size = await reader.stat();
  } catch (error) {
    if (!(error instanceof HostCommandUnavailableError && error.command === "get_file_metadata")) throw error;
  }
  checkCurrent();
  if (size !== undefined) {
    checkSize(size);
    if (size <= SINGLE_BASE64_BYTES) {
      try {
        const base64 = await reader.whole(maxBytes);
        if (typeof base64 !== "string") throw incomplete();
        checkSize(bytesInBase64(base64));
        return base64;
      } catch (error) {
        if (!isFileContentTooLarge(error)) throw error;
        checkCurrent();
      }
    }
  }
  // Use a multiple of three so intermediate ranges have no base64 padding.
  // Joining strings avoids decoding and re-encoding the entire file in JS.
  const ranges = await reader.ranges(3 * 512 * 1024);
  if (!ranges) throw new Error(tr(size === undefined ? "files.mediaSizeUnknown" : "files.updateDownloadSource"));
  checkSize(ranges.size);
  const parts: string[] = [];
  for (let offset = 0; offset < ranges.size;) {
    checkCurrent();
    const { base64, next } = await ranges.read(offset);
    if (next < ranges.size && next % 3 !== 0) throw incomplete();
    parts.push(base64);
    offset = next;
  }
  return parts.join("");
}

/** Adapt owner reads to a browser/phone save destination. Probe the first range
 * before opening the destination so an old owner cannot leave a partial file. */
export async function exportWorkspaceBinary(
  source: BinarySource,
  route: InvokeCommandOptions | undefined,
  file: { title: string; fileName: string; mimeType: string },
  stream: WindowShell["streamFileExport"],
  progress: (done: number, total: number) => void,
  signal?: AbortSignal,
) {
  const reader = binaryReader(source, route, signal);
  const ranges = stream && await reader.ranges(1024 * 1024);
  if (stream && ranges) {
    const { size } = ranges;
    progress(0, size);
    return stream({
      ...file, size, signal,
      async read(offset) {
        const chunk = await ranges.read(offset);
        progress(chunk.next, size);
        return chunk;
      },
    });
  }
  // Compatibility only: keep the whole base64 response below old OBP frame limits.
  const size = await reader.stat();
  if (size === undefined || size > SINGLE_BASE64_BYTES) {
    throw new Error(tr(stream ? "files.updateDownloadSource" : "files.updateDownloadClient"));
  }
  progress(0, size);
  const base64 = await reader.whole().catch(error => {
    if (isFileContentTooLarge(error)) throw new Error(tr(stream ? "files.updateDownloadSource" : "files.updateDownloadClient"));
    throw error;
  });
  if (typeof base64 !== "string" || bytesInBase64(base64) !== size) throw incomplete();
  if (stream) {
    // A legacy reply can still exceed a phone's single-write limit.
    return stream({
      ...file, size, signal,
      async read(offset) {
        const index = offset / 3 * 4;
        const part = base64.slice(index, index + CHUNK_BASE64);
        const next = offset + bytesInBase64(part);
        progress(next, size);
        return { next, base64: part };
      },
    });
  }
  progress(size, size);
  return { base64 };
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function binaryFileHash(base64: string): Promise<string> {
  const bytes = Uint8Array.from(atob(base64), character => character.charCodeAt(0));
  if (typeof crypto.createHash === "function") return crypto.createHash("sha256").update(bytes).digest("hex");
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

export async function workspaceBinaryHash(workspace: WorkspaceKey, path: string, maxBytes: number): Promise<string> {
  const route = workspace.deviceId ? { target: workspace.deviceId } : undefined;
  try {
    const encoded = await readWorkspaceBinaryPreview({ workspaceId: workspace.workspaceId, filePath: path }, route, { maxBytes });
    return await binaryFileHash(encoded);
  } catch (error) {
    if (error instanceof PreviewTooLarge) throw new Error("pdf-too-large");
    if (error instanceof UnavailableFile) {
      if (error.kind === "directory") throw new Error("destination-is-directory");
      if (error.kind === "missing") return "";
    }
    if (isWorkspaceFileMissing(error)) return "";
    throw error;
  }
}

/** Checked binary upload to the workspace owner, independent of the controller's filesystem. */
export async function writeWorkspaceBinary(options: {
  workspace: WorkspaceKey;
  path: string;
  base64: string;
  sha256: string;
  expectedHash: string;
  assertCurrent: () => void;
}): Promise<void> {
  const { workspace, path, base64 } = options;
  const transferId = hex(crypto.getRandomValues(new Uint8Array(32)));
  const totalBytes = bytesInBase64(base64);
  const identity = { transferId, path, workspaceId: workspace.workspaceId };
  const route = workspace.deviceId ? { target: workspace.deviceId } : undefined;
  const call = async (request: Record<string, unknown>) => {
    options.assertCurrent();
    const status = await invokeCommand<UploadStatus>("workspace_file_upload", { ...identity, ...request }, route);
    options.assertCurrent();
    if (status?.transferId !== transferId || status.totalBytes !== totalBytes ||
        !Number.isSafeInteger(status.nextOffset) || status.nextOffset < 0 || status.nextOffset > totalBytes ||
        typeof status.completed !== "boolean") throw new Error("Invalid upload cursor from the workspace");
    return status;
  };
  try {
    let status = await call({ action: "begin", totalBytes, sha256: options.sha256, expectedHash: options.expectedHash });
    while (!status.completed && status.nextOffset < totalBytes) {
      const offset = status.nextOffset;
      const index = offset / 3 * 4;
      if (!Number.isSafeInteger(index)) throw new Error("Invalid binary upload boundary");
      try {
        status = await call({ action: "append", offset, contentBase64: base64.slice(index, index + CHUNK_BASE64) });
      } catch (error) {
        status = await call({ action: "status" });
        if (status.nextOffset === offset) throw error;
      }
      if (status.nextOffset <= offset) throw new Error("Workspace upload made no progress");
    }
    if (!status.completed) {
      try { status = await call({ action: "finish" }); }
      catch (error) {
        if (String(error).includes("FILE_CONFLICT")) throw error;
        status = await call({ action: "status" });
        if (!status.completed) throw error;
      }
    }
    if (!status.completed || status.nextOffset !== totalBytes) throw new Error("Workspace upload is incomplete");
  } catch (error) {
    void invokeCommand("workspace_file_upload", { ...identity, action: "cancel" }, route).catch(() => undefined);
    throw error;
  }
}
