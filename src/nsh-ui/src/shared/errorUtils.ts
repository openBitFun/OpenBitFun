// Shared error extraction helpers for stores and scenes.

/** Returns a readable message string from any thrown value. */
export function errorMessageOf(error: unknown, fallback = ""): string {
  if (error instanceof Error) return error.message || String(error);
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error) {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === "string") return msg;
  }
  if (error === undefined || error === null) return fallback;
  try {
    return String(error);
  } catch {
    return fallback;
  }
}

/** The terminal cancellation result shared by the host's file transfer commands. */
export function isTransferCancelled(error: unknown): boolean {
  return errorMessageOf(error) === "Transfer cancelled";
}

/** Current file owners reject the read before encoding. Older ones can hit OBP's frame guard. */
export function isFileContentTooLarge(error: unknown): boolean {
  const message = errorMessageOf(error);
  return message.includes("FILE_CONTENT_TOO_LARGE:") ||
    (message.includes("response_too_large") && message.includes("read_file_content"));
}
