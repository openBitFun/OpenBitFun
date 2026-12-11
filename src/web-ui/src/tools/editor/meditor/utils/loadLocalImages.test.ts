// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  forceReloadLoadedLocalImages,
  getCachedLocalImageDataUrl,
  loadLocalImages,
  refreshLoadedLocalImages,
} from './loadLocalImages';
import { activateSurface } from '@/infrastructure/peer-device/deviceSurface';

const { readFileContent, getFileMetadata } = vi.hoisted(() => ({ readFileContent: vi.fn(), getFileMetadata: vi.fn() }));
vi.mock('@/infrastructure/api', () => ({ workspaceAPI: { readFileContent, getFileMetadata } }));
vi.mock('@/infrastructure/i18n', () => ({ i18nService: { t: (key: string) => key } }));
vi.mock('@/shared/utils/logger', () => ({
  createLogger: () => ({ warn: vi.fn(), error: vi.fn() }),
}));

describe('local image source changes', () => {
  it.each(['resolve', 'reject'] as const)('ignores a stale request that later %ss', async outcome => {
    let resolveOld!: (value: string) => void;
    let rejectOld!: (error: Error) => void;
    const oldPath = `/workspace/${outcome}-old.png`;
    const newPath = `/workspace/${outcome}-new.png`;
    const oldRead = new Promise<string>((resolve, reject) => { resolveOld = resolve; rejectOld = reject; });
    readFileContent.mockImplementation((path: string) => path === oldPath ? oldRead : Promise.resolve('bmV3'));
    const container = document.createElement('div');
    const image = document.createElement('img');
    container.append(image);
    image.dataset.localImage = 'true';
    image.dataset.localPath = oldPath;
    const oldLoad = loadLocalImages(container);
    await vi.waitFor(() => expect(readFileContent).toHaveBeenCalledWith(oldPath));
    image.dataset.localPath = newPath;
    image.alt = 'New image';
    await loadLocalImages(container);
    if (outcome === 'resolve') resolveOld('b2xk');
    else rejectOld(new Error('Old request failed'));
    await oldLoad;
    expect(image.getAttribute('src')).toBe('data:image/png;base64,bmV3');
    expect(image.alt).toBe('New image');
    expect(image.classList.contains('local-image-error')).toBe(false);
  });
  it('keeps identical image paths isolated by their document origin', async () => {
    activateSurface('local');
    const renderImage = () => {
      const container = document.createElement('div');
      const image = document.createElement('img');
      image.dataset.localImage = 'true';
      image.dataset.localPath = '/workspace/scoped-image.png';
      container.append(image);
      return { container, image };
    };
    const a = renderImage();
    const b = renderImage();
    const localRead = vi.fn(async () => 'bG9jYWw=');
    const remoteRead = vi.fn(async () => 'cmVtb3Rl');
    await loadLocalImages(a.container, { scope: { surfaceId: 'local' }, files: { readFileContent: localRead } });
    await loadLocalImages(b.container, { scope: { surfaceId: 'local', remoteConnectionId: 'ssh-a' }, files: { readFileContent: remoteRead } });
    expect(a.image.src).toBe('data:image/png;base64,bG9jYWw=');
    expect(b.image.src).toBe('data:image/png;base64,cmVtb3Rl');
    expect(localRead).toHaveBeenCalledOnce();
    expect(remoteRead).toHaveBeenCalledOnce();
  });

});

describe('embedded image disk version tracking', () => {
  const renderMarkedImage = (path: string) => {
    const container = document.createElement('div');
    const image = document.createElement('img');
    image.dataset.localImage = 'true';
    image.dataset.localPath = path;
    // Renderers mark the still-local source alongside the pending attributes.
    image.dataset.originalSrc = `./${path.split('/').pop()}`;
    container.append(image);
    return { container, image };
  };

  it('shows new bytes when the tab is reopened after an external overwrite', async () => {
    activateSurface('local');
    const path = '/workspace/versioned-reopen.png';
    const read = vi.fn().mockResolvedValue('b2xk');
    const meta = vi.fn().mockResolvedValue({ modified: 1, size: 3 });
    const access = { scope: { surfaceId: 'local' }, files: { readFileContent: read, getFileMetadata: meta } };
    const first = renderMarkedImage(path);
    await loadLocalImages(first.container, access);
    expect(first.image.getAttribute('src')).toBe('data:image/png;base64,b2xk');

    // An external tool overwrites the file, then the document is reopened.
    read.mockResolvedValue('bmV3');
    meta.mockResolvedValue({ modified: 2, size: 3 });
    const reopened = renderMarkedImage(path);
    await loadLocalImages(reopened.container, access);
    expect(reopened.image.getAttribute('src')).toBe('data:image/png;base64,bmV3');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('does not re-read the file while the disk version is unchanged', async () => {
    activateSurface('local');
    const path = '/workspace/versioned-unchanged.png';
    const read = vi.fn().mockResolvedValue('b2xk');
    const meta = vi.fn().mockResolvedValue({ modified: 7, size: 3 });
    const access = { scope: { surfaceId: 'local' }, files: { readFileContent: read, getFileMetadata: meta } };
    const first = renderMarkedImage(path);
    await loadLocalImages(first.container, access);
    const reopened = renderMarkedImage(path);
    await loadLocalImages(reopened.container, access);
    expect(reopened.image.getAttribute('src')).toBe('data:image/png;base64,b2xk');
    expect(read).toHaveBeenCalledOnce();
  });

  it('keeps the cached image when the metadata probe fails', async () => {
    activateSurface('local');
    const path = '/workspace/versioned-probe-failure.png';
    const read = vi.fn().mockResolvedValue('b2xk');
    const meta = vi.fn().mockResolvedValue({ modified: 7, size: 3 });
    const access = { scope: { surfaceId: 'local' }, files: { readFileContent: read, getFileMetadata: meta } };
    const first = renderMarkedImage(path);
    await loadLocalImages(first.container, access);

    meta.mockRejectedValue(new Error('remote unavailable'));
    const reopened = renderMarkedImage(path);
    await loadLocalImages(reopened.container, access);
    expect(reopened.image.getAttribute('src')).toBe('data:image/png;base64,b2xk');
    expect(reopened.image.classList.contains('local-image-error')).toBe(false);
    expect(read).toHaveBeenCalledOnce();
  });

  it('refreshes a loaded image in place and skips unchanged files', async () => {
    activateSurface('local');
    const path = '/workspace/refreshed-in-place.png';
    const read = vi.fn().mockResolvedValue('b2xk');
    const meta = vi.fn().mockResolvedValue({ modified: 1, size: 3 });
    const access = { scope: { surfaceId: 'local' }, files: { readFileContent: read, getFileMetadata: meta } };
    const { container, image } = renderMarkedImage(path);
    await loadLocalImages(container, access);
    expect(image.getAttribute('data-local-loaded-path')).toBe(path);

    read.mockResolvedValue('bmV3');
    meta.mockResolvedValue({ modified: 2, size: 3 });
    await refreshLoadedLocalImages(container);
    expect(image.getAttribute('src')).toBe('data:image/png;base64,bmV3');
    expect(read).toHaveBeenCalledTimes(2);

    await refreshLoadedLocalImages(container);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('clears the cache and re-reads on the forced refresh entry', async () => {
    activateSurface('local');
    const path = '/workspace/forced-refresh.png';
    const read = vi.fn().mockResolvedValue('b2xk');
    const meta = vi.fn().mockResolvedValue({ modified: 1, size: 3 });
    const access = { scope: { surfaceId: 'local' }, files: { readFileContent: read, getFileMetadata: meta } };
    const { container, image } = renderMarkedImage(path);
    await loadLocalImages(container, access);
    expect(getCachedLocalImageDataUrl(path, access)).toBe('data:image/png;base64,b2xk');

    // The disk version did not change, but the refresh action still re-reads.
    read.mockResolvedValue('bmV3');
    await forceReloadLoadedLocalImages(container);
    expect(read).toHaveBeenCalledTimes(2);
    expect(image.getAttribute('src')).toBe('data:image/png;base64,bmV3');
    expect(getCachedLocalImageDataUrl(path, access)).toBe('data:image/png;base64,bmV3');
  });

  it('does not rewrite an image whose node source was edited to a remote URL', async () => {
    activateSurface('local');
    const path = '/workspace/edited-to-remote.png';
    const read = vi.fn().mockResolvedValue('b2xk');
    const meta = vi.fn().mockResolvedValue({ modified: 1, size: 3 });
    const access = { scope: { surfaceId: 'local' }, files: { readFileContent: read, getFileMetadata: meta } };
    const { container, image } = renderMarkedImage(path);
    await loadLocalImages(container, access);
    expect(image.getAttribute('src')).toBe('data:image/png;base64,b2xk');

    // The user edits the image node to a remote URL. The renderer drops the
    // local-source markers; even a leftover registration marker must not
    // make polling restore the old local bytes over the edited source.
    image.removeAttribute('data-original-src');
    image.setAttribute('src', 'https://example.com/new.png');
    meta.mockResolvedValue({ modified: 2, size: 3 });
    read.mockResolvedValue('bmV3');
    await refreshLoadedLocalImages(container);
    await forceReloadLoadedLocalImages(container);
    expect(image.getAttribute('src')).toBe('https://example.com/new.png');
    expect(read).toHaveBeenCalledOnce();
  });
});
