// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ImageViewer } from './ImageViewer';

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  meta: vi.fn(),
  localRead: vi.fn(),
  current: vi.fn(() => true),
  ticks: [] as Array<() => void>,
}));
vi.mock('../services/EditorDocument', () => {
  const session = { files: { readFileContent: mocks.read, getFileMetadata: mocks.meta }, isCurrent: mocks.current };
  return { useEditorDocument: () => session };
});
vi.mock('../utils/fileSyncPolling', () => ({
  startEditorFileSyncPolling: (tick: () => void) => {
    mocks.ticks.push(tick);
    return () => {};
  },
}));
vi.mock('@/infrastructure/api', () => ({ workspaceAPI: { readWorkspaceFile: mocks.localRead } }));
vi.mock('@/infrastructure/i18n', () => {
  const t = (key: string) => key;
  return { useI18n: () => ({ t }) };
});
vi.mock('@openbitfun/ui', async (importOriginal) => ({
  ...await importOriginal<typeof import('@openbitfun/ui')>(),
  OverflowText: ({ children }: React.PropsWithChildren) => <span>{children}</span>,
  Button: ({ children, onClick }: React.PropsWithChildren<{ onClick?: () => void }>) => <button onClick={onClick}>{children}</button>,
  Icon: () => null,
  Toolbar: ({ leading, trailing }: { leading: React.ReactNode; trailing: React.ReactNode }) => <div>{leading}{trailing}</div>,
  ToolbarGroup: ({ children }: React.PropsWithChildren) => <div>{children}</div>,
  ToolbarSeparator: () => null,
  Tooltip: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  mocks.ticks.length = 0;
  mocks.meta.mockResolvedValue({ modified: 1000, size: 4 });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

it('uses supplied bytes without local IO and reports the actual byte size', async () => {
  await act(async () => root.render(<ImageViewer filePath="dispatch-file://job/a.png" imageSource={{ dataUrl: 'data:image/png;base64,AP8B', size: 3 }} />));
  expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AP8B');
  expect(container.textContent).toContain('3 B');
  expect(mocks.read).not.toHaveBeenCalled();
  expect(mocks.localRead).not.toHaveBeenCalled();
});

it('does not retry a failed read until the tab is reactivated', async () => {
  mocks.read.mockRejectedValue(new Error('offline'));
  await act(async () => root.render(<ImageViewer filePath="/remote/a.png" />));
  expect(mocks.read).toHaveBeenCalledTimes(1);
  await act(async () => root.render(<ImageViewer filePath="/remote/a.png" isActiveTab={false} />));
  expect(mocks.read).toHaveBeenCalledTimes(1);
  await act(async () => root.render(<ImageViewer filePath="/remote/a.png" isActiveTab />));
  expect(mocks.read).toHaveBeenCalledTimes(2);
});

it('drops a stale read after switching to an immutable dispatch result', async () => {
  let complete!: (value: string) => void;
  mocks.read.mockImplementation(() => new Promise<string>(resolve => { complete = resolve; }));
  await act(async () => root.render(<ImageViewer filePath="/remote/a.png" />));
  await act(async () => root.render(<ImageViewer filePath="dispatch-file://job/b.png" imageSource={{ dataUrl: 'data:image/png;base64,Ag==', size: 1 }} />));
  await act(async () => complete('AQ=='));
  expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,Ag==');
});

it('reloads the preview when the file changes on disk and keeps the current zoom', async () => {
  mocks.read.mockResolvedValue('AP8B');
  await act(async () => root.render(<ImageViewer filePath="/remote/a.png" />));
  expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AP8B');
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="editor.imageViewer.zoomIn"]')!.click());
  const tick = mocks.ticks[mocks.ticks.length - 1];
  mocks.meta.mockResolvedValue({ modified: 2000, size: 9 });
  mocks.read.mockResolvedValue('AQID');
  await act(async () => tick());
  expect(mocks.read).toHaveBeenCalledTimes(2);
  expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AQID');
  expect(container.querySelector('.openbitfun-image-viewer__image')?.getAttribute('style')).toContain('scale(1.25)');
  await act(async () => tick());
  expect(mocks.read).toHaveBeenCalledTimes(2);
});

it('does not poll disk metadata for immutable dispatch sources', async () => {
  await act(async () => root.render(<ImageViewer filePath="dispatch-file://job/a.png" imageSource={{ dataUrl: 'data:image/png;base64,AP8B', size: 3 }} />));
  await act(async () => root.render(<ImageViewer filePath="dispatch-file://job/b.png" />));
  expect(mocks.ticks).toHaveLength(0);
  expect(mocks.meta).not.toHaveBeenCalled();
  expect(mocks.read).not.toHaveBeenCalled();
});

it('re-reads the file when the refresh button is clicked', async () => {
  mocks.read.mockResolvedValue('AP8B');
  await act(async () => root.render(<ImageViewer filePath="/remote/a.png" />));
  expect(mocks.read).toHaveBeenCalledTimes(1);
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="editor.imageViewer.refresh"]')!.click());
  expect(mocks.read).toHaveBeenCalledTimes(2);
});

it('allows manual refresh to recover from a failed read', async () => {
  mocks.read.mockRejectedValueOnce(new Error('offline')).mockResolvedValue('AP8B');
  await act(async () => root.render(<ImageViewer filePath="/remote/a.png" />));
  expect(container.textContent).toContain('editor.imageViewer.loadImageFailedWithMessage');
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="editor.imageViewer.refresh"]')!.click());
  expect(mocks.read).toHaveBeenCalledTimes(2);
  expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AP8B');
});

it('joins the overlay stack in fullscreen and restores its control on Escape', async () => {
  await act(async () => root.render(<ImageViewer filePath="dispatch-file://job/a.png" imageSource={{ dataUrl: 'data:image/png;base64,AP8B', size: 3 }} />));
  const label = 'editor.imageViewer.enterFullscreen';
  await act(async () => container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.closest('[data-openbitfun-overlay-layer]')).not.toBeNull();
  expect(dialog.getAttribute('aria-modal')).toBe('true');
  expect(container.hasAttribute('inert')).toBe(true);
  await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Escape', bubbles: true, cancelable: true,
  })));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(container.hasAttribute('inert')).toBe(false);
  expect(document.activeElement).toBe(container.querySelector(`[aria-label="${label}"]`));
  expect(mocks.read).not.toHaveBeenCalled();
});
