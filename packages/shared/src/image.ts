import type { PhotoWithScrambleId } from './client';
import {
    generateImageCacheKey,
    getCachedImageEntry,
    setCachedImage,
    setCachedImageMetadata,
} from './cache';
import { getSliceCount } from './data';
import { prepareImageProcessing, processImage } from './image-bridge';

export interface ProcessedImage {
    data: ArrayBuffer;
    width: number;
    height: number;
    byteLength: number;
}

const RETRY_DELAYS_MS = [400, 1000, 2000];

// Upstream /setting rotates these mirrors. Cached chapter metadata can outlive
// a host, so choose a route at download time without rewriting the cache key.
const PHOTO_MIRRORS = ['cdn-msp.jmapiproxy1.cc', 'cdn-msp3.jmapiproxy3.cc', 'cdn-msp2.jmapiproxy1.cc'];
const PHOTO_HOST = /^(?:cdn-msp[123]?|tencent)\.(?:jmapiproxy[123]\.cc|jmdanjonproxy\.(?:vip|xyz))$/;
let preferredMirror: string | undefined;

function photoRoutes(url: string) {
    // Never copy signed URLs, credentials or arbitrary paths to another host.
    const match = /^https:\/\/([^/]+)(\/media\/photos\/\d+\/[\w-]+\.(?:webp|jpe?g|png|gif))$/i.exec(url);
    if (!match || !PHOTO_HOST.test(match[1])) return [url];
    const [, original, path] = match;
    // The .vip pool repeatedly failed TLS handshakes. Keep it as a fallback.
    const hosts = original.endsWith('.vip')
        ? [...PHOTO_MIRRORS.slice(0, 2), original, PHOTO_MIRRORS[2]]
        : [original, ...PHOTO_MIRRORS];
    if (preferredMirror) hosts.unshift(preferredMirror);
    return [...new Set(hosts)].slice(0, RETRY_DELAYS_MS.length + 1).map(host => `https://${host}${path}`);
}

export type ProcessPhotoImageOptions = {
    cacheWriteMode?: 'blocking' | 'background';
    fetchImpl?: typeof fetch;
};

export function shouldRetryImageStatus(status: number) {
    return status === 408 || status === 425 || status === 429 || status >= 500;
}

function getRetryAfterMs(response: Response) {
    const raw = response.headers.get('retry-after');
    if (!raw) return null;
    const seconds = Number(raw);
    if (Number.isFinite(seconds)) return Math.min(Math.max(seconds * 1000, 0), 5000);
    const timestamp = Date.parse(raw);
    if (!Number.isFinite(timestamp)) return null;
    return Math.min(Math.max(timestamp - Date.now(), 0), 5000);
}

function throwIfAborted(signal?: AbortSignal) {
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        throwIfAborted(signal);
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        }, { once: true });
    });
}

async function downloadImage(url: string, fetchImpl: typeof fetch, signal: AbortSignal | undefined, quickFallback: boolean) {
    const controller = new AbortController();
    const cancel = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', cancel, { once: true });
    // Bound connection stalls separately from transfers on slow links.
    let timeout = setTimeout(() => controller.abort(), quickFallback ? 3500 : 8000);
    try {
        const response = await fetchImpl(url, { signal: controller.signal });
        clearTimeout(timeout);
        if (!response.ok) {
            void response.body?.cancel().catch(() => {});
            return { response };
        }
        timeout = setTimeout(() => controller.abort(), 20000);
        return { bytes: await response.arrayBuffer() };
    } finally {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', cancel);
    }
}

async function readImageDimensions(data: ArrayBuffer, signal?: AbortSignal) {
    throwIfAborted(signal);
    const bitmap = await createImageBitmap(new Blob([data], { type: 'image/jpeg' }));
    try {
        throwIfAborted(signal);
        return { width: bitmap.width, height: bitmap.height };
    } finally {
        bitmap.close();
    }
}

export async function encodeScrambledImageAsJpeg(
    source: ArrayBuffer,
    sliceCount: number,
    signal?: AbortSignal,
): Promise<ProcessedImage> {
    throwIfAborted(signal);
    const result = await processImage(source, sliceCount, { format: 'jpeg', signal });
    throwIfAborted(signal);
    return { data: result.data.buffer as ArrayBuffer, width: result.width, height: result.height, byteLength: result.data.byteLength };
}

export async function getProcessedPhotoImage(
    photo: Pick<PhotoWithScrambleId, 'id' | 'scrambleId'>,
    image: { name: string; url: string },
    signal?: AbortSignal,
    options: ProcessPhotoImageOptions = {},
): Promise<ProcessedImage> {
    const cacheKey = generateImageCacheKey(photo.id, image.name);
    let storedKey = cacheKey;
    let cached = await getCachedImageEntry(storedKey);
    if (!cached) {
        storedKey = `${photo.id}/${image.name}`;
        cached = await getCachedImageEntry(storedKey);
    }
    throwIfAborted(signal);

    if (cached) {
        let width = cached.width;
        let height = cached.height;
        if (width === null || height === null) {
            const dimensions = await readImageDimensions(cached.data, signal);
            width = dimensions.width;
            height = dimensions.height;
            await setCachedImageMetadata(storedKey, width, height, cached.byteLength);
        }
        return {
            data: cached.data,
            width,
            height,
            byteLength: cached.byteLength,
        };
    }

    // Only uncached pages need codecs; do not delay downloading their source.
    prepareImageProcessing(image.name);
    const fetchImpl = options.fetchImpl ?? fetch;
    const routes = photoRoutes(image.url);
    const filename = image.url.split('/').pop() || image.name;
    const sliceCount = getSliceCount(photo.scrambleId, Number.parseInt(photo.id, 10), filename);
    let processed: ProcessedImage | undefined;
    let lastError: unknown;
    const attempts = routes.length === 1 ? RETRY_DELAYS_MS.length + 1 : routes.length;
    for (let attempt = 0; attempt < attempts; attempt++) {
        const url = routes[attempt] ?? image.url;
        let retryAfterMs: number | null = null;
        let decoding = false;
        try {
            throwIfAborted(signal);
            const { response, bytes } = await downloadImage(url, fetchImpl, signal, routes.length > 1 && attempt === 0);
            if (response) {
                if (!shouldRetryImageStatus(response.status) && url === image.url) {
                    throw new DOMException(`HTTP ${response.status}`, 'NotRetryableError');
                }
                retryAfterMs = getRetryAfterMs(response);
                throw new Error(`HTTP ${response.status}`);
            }
            throwIfAborted(signal);
            decoding = true;
            processed = await encodeScrambledImageAsJpeg(bytes, sliceCount, signal);
            if (routes.length > 1) preferredMirror = new URL(url).hostname;
            break;
        } catch (error) {
            if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
            if (decoding && routes.length === 1) throw error;
            if (error instanceof DOMException && error.name === 'NotRetryableError') throw error;
            lastError = error;
            if (attempt + 1 < attempts) {
                const backoff = retryAfterMs ?? (routes.length === 1 ? RETRY_DELAYS_MS[attempt] : 0);
                if (backoff) await delay(backoff, signal);
            }
        }
    }
    if (!processed) {
        throw lastError instanceof Error ? lastError : new Error(`下载图片 ${image.name} 失败`);
    }

    const cacheWrite = setCachedImage(cacheKey, processed.data, {
        width: processed.width,
        height: processed.height,
    });
    if (options.cacheWriteMode === 'background') void cacheWrite.catch(() => {});
    else await cacheWrite;
    return processed;
}
