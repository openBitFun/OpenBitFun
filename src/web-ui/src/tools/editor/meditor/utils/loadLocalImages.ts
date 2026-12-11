import type { ResourceFileAccess } from '@/infrastructure/api/ResourceFileContext';
import { getActiveSurfaceId, getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
/**
 * Async local image loader.
 * After Markdown render, resolves images marked with `data-local-image`.
 */

import { getMimeType } from './rehype-local-images';
import { createLogger } from '@/shared/utils/logger';
import { i18nService } from '@/infrastructure/i18n';
import {
  diskVersionFromMetadata,
  diskVersionsDiffer,
  type DiskFileVersion,
} from '@/tools/editor/utils/diskFileVersion';

const log = createLogger('loadLocalImages');

type LocalImageCacheEntry = { dataUrl: string; version: DiskFileVersion | null };

const localImageDataUrlCache = new Map<string, LocalImageCacheEntry>();
const localImageRequestCache = new Map<string, Promise<string>>();
/**
 * Last file access a container was loaded with, so polling and manual refresh
 * re-read through the same document origin (surface + remote connection).
 * Weakly keyed by the container: the access object never references the
 * container, so a closed document releases its entry.
 */
const containerFileAccessRegistry = new WeakMap<HTMLElement, ResourceFileAccess | null | undefined>();
/** Guards against overlapping poll refreshes for the same container. */
const pendingRefreshContainers = new WeakSet<HTMLElement>();
/**
 * Loaded images keep `data-local-loaded-path` (set in markLocalImageLoaded) so
 * polling and the refresh action can find them after the pending markers are
 * removed. The DOM is the registry, so detached elements need no cleanup.
 * `data-original-src` marks the still-local source the element was loaded
 * from; renderers drop it when a node is re-pointed at another source.
 */

function markLocalImageLoaded(img: HTMLImageElement, dataUrl: string, localPath: string): void {
  if (img.src !== dataUrl) {
    img.src = dataUrl;
  }

  img.classList.remove('local-image-loading', 'local-image-error');
  img.classList.add('local-image-loaded');
  img.removeAttribute('data-local-image');
  img.removeAttribute('data-local-path');
  img.setAttribute('data-local-loaded-path', localPath);
}

function imageKey(path: string, access?: ResourceFileAccess | null): string {
  return JSON.stringify([access?.scope.surfaceId ?? getActiveSurfaceId(), access?.scope.remoteConnectionId ?? '', path]);
}

/**
 * Probe the current disk identity of a local image. Failures (offline host,
 * remote hiccup, missing metadata support) yield null and callers keep the
 * cached image instead of failing.
 */
async function readLocalImageDiskVersion(localPath: string, access?: ResourceFileAccess | null): Promise<DiskFileVersion | null> {
  try {
    const { workspaceAPI } = await import('@/infrastructure/api');
    const files = access?.files ?? workspaceAPI;
    if (typeof files.getFileMetadata !== 'function') {
      return null;
    }
    return diskVersionFromMetadata(await files.getFileMetadata(localPath));
  } catch {
    return null;
  }
}

async function getLocalImageDataUrl(localPath: string, access?: ResourceFileAccess | null): Promise<string> {
  const key = imageKey(localPath, access);
  const surface = getActiveSurfaceScope();
  const cachedEntry = localImageDataUrlCache.get(key);

  if (cachedEntry) {
    const currentVersion = await readLocalImageDiskVersion(localPath, access);
    if (!currentVersion) {
      // Metadata unavailable; keep serving the cached bytes.
      return cachedEntry.dataUrl;
    }
    if (!cachedEntry.version) {
      // The original read had no version baseline; adopt the current one so
      // later external changes are detected without forcing a reload now.
      cachedEntry.version = currentVersion;
      return cachedEntry.dataUrl;
    }
    if (!diskVersionsDiffer(cachedEntry.version, currentVersion)) {
      return cachedEntry.dataUrl;
    }
    // The file changed on disk; fall through and re-read it.
  }

  const pendingRequest = localImageRequestCache.get(key);
  if (pendingRequest) {
    return pendingRequest;
  }

  const request = (async () => {
    const { workspaceAPI } = await import('@/infrastructure/api');
    surface.assertCurrent('read markdown image');
    // Probe before reading content: if the file changes between probe and
    // read, the recorded baseline predates the change and the next probe
    // detects the difference, converging on the current bytes.
    const versionBefore = await readLocalImageDiskVersion(localPath, access);
    surface.assertCurrent('read markdown image');
    const base64Content = await (access?.files ?? workspaceAPI).readFileContent(localPath);
    surface.assertCurrent('read markdown image');
    const mimeType = getMimeType(localPath);
    const dataUrl = `data:${mimeType};base64,${base64Content}`;

    localImageDataUrlCache.set(key, { dataUrl, version: versionBefore });
    localImageRequestCache.delete(key);

    return dataUrl;
  })().catch((error) => {
    localImageRequestCache.delete(key);
    throw error;
  });

  localImageRequestCache.set(key, request);
  return request;
}

export function getCachedLocalImageDataUrl(localPath: string, access?: ResourceFileAccess | null): string | undefined {
  return localImageDataUrlCache.get(imageKey(localPath, access))?.dataUrl;
}

export function invalidateCachedLocalImageDataUrl(localPath: string, access?: ResourceFileAccess | null): void {
  const key = imageKey(localPath, access);
  localImageDataUrlCache.delete(key);
  localImageRequestCache.delete(key);
}

function collectLoadedLocalImages(container: HTMLElement): Array<{ img: HTMLImageElement; localPath: string }> {
  return Array.from(container.querySelectorAll<HTMLImageElement>('img[data-local-loaded-path][data-original-src]'))
    .map((img) => ({ img, localPath: img.getAttribute('data-local-loaded-path') ?? '' }))
    .filter((entry) => entry.localPath !== '');
}

function isRegistrationCurrent(img: HTMLImageElement, localPath: string): boolean {
  return img.getAttribute('data-local-loaded-path') === localPath && !!img.getAttribute('data-original-src');
}

/**
 * Re-check loaded local images against the disk and swap in new bytes when
 * the file changed. Cached images with an unchanged version are not re-read.
 * @param container Container holding the rendered document.
 */
export async function refreshLoadedLocalImages(container: HTMLElement): Promise<void> {
  if (pendingRefreshContainers.has(container)) {
    return;
  }
  const images = collectLoadedLocalImages(container);
  if (images.length === 0) {
    return;
  }
  const access = containerFileAccessRegistry.get(container);
  pendingRefreshContainers.add(container);
  try {
    await Promise.allSettled(images.map(async ({ img, localPath }) => {
      try {
        const dataUrl = await getLocalImageDataUrl(localPath, access);
        // The same image element may now point at another source.
        if (!isRegistrationCurrent(img, localPath)) return;
        markLocalImageLoaded(img, dataUrl, localPath);
      } catch (error) {
        log.warn('Failed to refresh a loaded markdown image', { path: localPath, error });
      }
    }));
  } finally {
    pendingRefreshContainers.delete(container);
  }
}

/**
 * Clear the cached bytes of every loaded local image in the container and
 * force a re-read, for the manual refresh action.
 * @param container Container holding the rendered document.
 */
export async function forceReloadLoadedLocalImages(container: HTMLElement): Promise<void> {
  const access = containerFileAccessRegistry.get(container);
  for (const { localPath } of collectLoadedLocalImages(container)) {
    invalidateCachedLocalImageDataUrl(localPath, access);
  }
  await refreshLoadedLocalImages(container);
}

/**
 * Load all images marked as local images inside the container.
 * @param container Container holding image elements.
 */
export async function loadLocalImages(container: HTMLElement, access?: ResourceFileAccess | null): Promise<void> {
  containerFileAccessRegistry.set(container, access);
  const localImages = container.querySelectorAll<HTMLImageElement>('img[data-local-image="true"]');
  
  if (localImages.length === 0) {
    return;
  }
  
  const loadPromises = Array.from(localImages).map(async (img) => {
    const localPath = img.getAttribute('data-local-path');
    
    if (!localPath) {
      log.warn('Image missing data-local-path attribute');
      return;
    }
    
    try {
      const dataUrl = await getLocalImageDataUrl(localPath, access);
      // The same image element may now point at another source.
      if (img.getAttribute('data-local-path') !== localPath) return;
      markLocalImageLoaded(img, dataUrl, localPath);
    } catch (error) {
      if (img.getAttribute('data-local-path') !== localPath) return;
      log.error('Failed to load local image', { path: localPath, error });
      
      img.classList.remove('local-image-loading');
      img.classList.add('local-image-error');
      
      const originalSrc = img.getAttribute('data-original-src') || localPath;
      img.alt = i18nService.t('tools:editor.meditor.localImageAltLoadFailedWithSrc', { src: originalSrc });
      img.title = i18nService.t('tools:editor.meditor.localImageTitleUnableToLoadWithPath', { path: localPath });
    }
  });
  
  await Promise.allSettled(loadPromises);
}
