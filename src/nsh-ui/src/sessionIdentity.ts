import { computed, signal } from "nsh";

export const activeSessionId = signal<string | null>(null);
/** Empty on a connection without the fleet layer. */
export const activeSessionDevice = signal("");
export const secondarySessionId = signal<string | null>(null);
export const secondarySessionDevice = signal("");
export const splitPaneOpen = signal(false);
export const sideQuestionOpen = signal(false);

/** Independent MiniApp companion floating chat session identity (never mutates main panes). */
export const companionChatOpen = signal(false);
export const companionSessionId = signal<string | null>(null);
export const companionSessionDevice = signal("");
export const companionWorkspaceId = signal<string | null>(null);

export const activeSessionKey = computed<string | null>(() => {
  const id = activeSessionId();
  return id ? `${activeSessionDevice()}/${id}` : null;
});

export const secondarySessionKey = computed<string | null>(() => {
  const id = secondarySessionId();
  return splitPaneOpen() && id ? `${secondarySessionDevice()}/${id}` : null;
});

export const companionSessionKey = computed<string | null>(() => {
  const id = companionSessionId();
  return id ? `${companionSessionDevice()}/${id}` : null;
});
