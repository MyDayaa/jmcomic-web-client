import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';

import { readFile } from 'node:fs/promises';
import { createImageProcessor } from 'jmcomic-sdk-pwa/image';
import { createNodeWasmLoader } from 'jmcomic-sdk-pwa/node';
import { configureImageProcessing } from '../src/image-bridge';

const source = new Uint8Array(await readFile(new URL('../../sdk/test/fixtures/17x103-10-upright.png', import.meta.url)));
const processor = createImageProcessor({ loadWasm: createNodeWasmLoader() });
const expected = await processor.process(source, 0);
before(() => {
    Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: new IDBFactory() });
    Object.defineProperty(globalThis, 'IDBKeyRange', { configurable: true, value: IDBKeyRange });
    configureImageProcessing((data, slices, options) => processor.process(new Uint8Array(data), slices, options));
});

describe('processed image network policy', () => {
    it('classifies retryable response statuses', async () => {
        const { shouldRetryImageStatus } = await import('../src/image');
        for (const status of [408, 425, 429, 500, 503]) assert.equal(shouldRetryImageStatus(status), true);
        for (const status of [200, 400, 401, 404, 499]) assert.equal(shouldRetryImageStatus(status), false);
    });

    it('does not retry permanent client failures', async () => {
        const { getProcessedPhotoImage } = await import('../src/image');
        let calls = 0;
        const fetchImpl: typeof fetch = async () => {
            calls += 1;
            return new Response('missing', { status: 404 });
        };
        await assert.rejects(
            getProcessedPhotoImage(
                { id: '1001', scrambleId: 999999 },
                { name: 'missing.jpg', url: 'https://example.test/missing.jpg' },
                undefined,
                { fetchImpl },
            ),
            (error: unknown) => error instanceof DOMException && error.name === 'NotRetryableError',
        );
        assert.equal(calls, 1);
    });

    it('retries transient responses and caches the decoded result', async () => {
        const { getProcessedPhotoImage } = await import('../src/image');
        let calls = 0;
        const fetchImpl: typeof fetch = async () => {
            calls += 1;
            if (calls === 1) return new Response('busy', { status: 429, headers: { 'retry-after': '0' } });
            return new Response(source.slice(), { status: 200 });
        };
        const photo = { id: '1002', scrambleId: 999999 };
        const image = { name: 'page.jpg', url: 'https://example.test/page.jpg' };
        const result = await getProcessedPhotoImage(photo, image, undefined, { fetchImpl });
        assert.equal(calls, 2);
        assert.deepEqual({ width: result.width, height: result.height, byteLength: result.byteLength }, {
            width: 17,
            height: 103,
            byteLength: expected.data.byteLength,
        });
        assert.deepEqual(new Uint8Array(result.data), expected.data);

        const cached = await getProcessedPhotoImage(photo, image, undefined, {
            fetchImpl: async () => { throw new Error('cache was not used'); },
        });
        assert.deepEqual(new Uint8Array(cached.data), expected.data);
        assert.equal(cached.width, 17);
        assert.equal(cached.height, 103);
    });

    it('returns before a background cache write is required by the caller', async () => {
        const { getProcessedPhotoImage } = await import('../src/image');
        const result = await getProcessedPhotoImage(
            { id: '1003', scrambleId: 999999 },
            { name: 'background.jpg', url: 'https://example.test/background.jpg' },
            undefined,
            {
                cacheWriteMode: 'background',
                fetchImpl: async () => new Response(source.slice(), { status: 200 }),
            },
        );
        assert.equal(result.byteLength, expected.data.byteLength);
    });

    it('stops retrying as soon as its signal is aborted', async () => {
        const { getProcessedPhotoImage } = await import('../src/image');
        const controller = new AbortController();
        controller.abort(new DOMException('stopped', 'AbortError'));
        let calls = 0;
        await assert.rejects(
            getProcessedPhotoImage(
                { id: '1004', scrambleId: 999999 },
                { name: 'aborted.jpg', url: 'https://example.test/aborted.jpg' },
                controller.signal,
                { fetchImpl: async () => { calls += 1; return new Response(); } },
            ),
            (error: unknown) => error instanceof DOMException && error.name === 'AbortError',
        );
        assert.equal(calls, 0);
    });
});

describe('chapter image mirrors', () => {
    const photo = { id: '417190', scrambleId: 999999 };
    const page = (name: string) => ({ name, url: `https://cdn-msp3.jmdanjonproxy.vip/media/photos/417190/${name}` });

    it('switches on transport errors, remembers a decoded mirror and preserves cached pages', async () => {
        const { getProcessedPhotoImage } = await import('../src/image');
        const urls: string[] = [];
        const fetchImpl: typeof fetch = async input => {
            urls.push(String(input));
            if (urls.length === 1) throw new TypeError('Failed to fetch');
            return new Response(source.slice());
        };
        const first = await getProcessedPhotoImage(photo, page('00001.webp'), undefined, { fetchImpl });
        assert.equal(first.width, 17);
        assert.equal(urls.length, 2);
        assert.notEqual(urls[0], urls[1]);
        assert.equal(new URL(urls[1]).pathname, '/media/photos/417190/00001.webp');
        await getProcessedPhotoImage(photo, page('00002.webp'), undefined, { fetchImpl });
        assert.equal(urls[2], urls[1].replace('00001', '00002'));
        await getProcessedPhotoImage(photo, page('00001.webp'), undefined, { fetchImpl });
        assert.equal(urls.length, 3);
    });

    it('times out a stuck request, skips an HTML error page and decodes the next mirror', async t => {
        const { getProcessedPhotoImage } = await import('../src/image');
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const hosts = new Set<string>();
        const fetchImpl: typeof fetch = async (input, init) => {
            hosts.add(new URL(String(input)).host);
            if (hosts.size === 1) {
                return new Promise<Response>((_, reject) => {
                    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
                    t.mock.timers.tick(3500);
                });
            }
            if (hosts.size === 2) return new Response('<html>Unavailable</html>');
            return new Response(source.slice());
        };
        const result = await getProcessedPhotoImage(photo, page('00003.webp'), undefined, { fetchImpl });
        assert.equal(hosts.size, 3);
        assert.equal(result.width, 17);
    });

    it('keeps signed URLs on their own host and propagates cancellation without failover', async () => {
        const { getProcessedPhotoImage } = await import('../src/image');
        for (const suffix of ['?signed=1', '']) {
            const image = page('00004.webp');
            image.url += suffix;
            const controller = new AbortController();
            const urls: string[] = [];
            const fetchImpl: typeof fetch = async (input, init) => {
                urls.push(String(input));
                controller.abort();
                init!.signal!.throwIfAborted();
                throw new Error('request was not cancelled');
            };
            await assert.rejects(getProcessedPhotoImage(photo, image, controller.signal, { fetchImpl }), { name: 'AbortError' });
            assert.equal(urls.length, 1);
            if (suffix) assert.equal(urls[0], image.url);
        }
    });
});

it('bounds retries and never requests the same failing mirror twice for a page', async () => {
    const { getProcessedPhotoImage } = await import('../src/image');
    const urls: string[] = [];
    const fetchImpl: typeof fetch = async input => {
        urls.push(String(input));
        return new Response('unavailable', { status: 503 });
    };
    await assert.rejects(getProcessedPhotoImage(
        { id: '417190', scrambleId: 999999 },
        { name: '00005.webp', url: 'https://cdn-msp3.jmdanjonproxy.vip/media/photos/417190/00005.webp' },
        undefined,
        { fetchImpl },
    ), /HTTP 503/);
    assert.equal(urls.length, 4);
    assert.equal(new Set(urls).size, 4);
});
