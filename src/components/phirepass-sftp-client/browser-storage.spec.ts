import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NotEnoughRoom, remove_leftovers, store_in_browser } from './browser-storage';

const MiB = 1024 * 1024;
const HOUR = 60 * 60 * 1000;

/** The browser's storage, its locks and its free space, as far as a download uses them. */
function fake_browser(quota = 1000 * MiB) {
    const files = new Map<string, { bytes: number; lastModified: number }>();
    const held = new Set<string>();
    const state = { quota, granted: quota, folder: false };

    const handle = (name: string) => ({
        getFile: async () => ({ size: files.get(name)!.bytes, lastModified: files.get(name)!.lastModified }),
        createWritable: async () => ({
            write: async (op: { position: number; data: Uint8Array }) => {
                files.get(name)!.bytes = op.position + op.data.length;
            },
            close: async () => undefined,
            abort: async () => undefined,
        }),
    });
    const folder = {
        getFileHandle: async (name: string) => {
            files.set(name, { bytes: 0, lastModified: Date.now() });
            return handle(name);
        },
        removeEntry: async (name: string) => void files.delete(name),
        entries: async function* () {
            for (const name of [...files.keys()]) yield [name, handle(name)];
        },
    };
    const storage = {
        getDirectory: vi.fn(async () => ({
            getDirectoryHandle: async (_: string, options?: { create: boolean }) => {
                if (!state.folder && !options?.create) throw new Error('NotFoundError');
                state.folder = true;
                return folder;
            },
        })),
        estimate: async () => ({ quota: state.quota, usage: 0 }),
        persist: vi.fn(async () => {
            state.quota = state.granted;
            return true;
        }),
    };
    const locks = {
        request: async (name: string, a: any, b?: any) => {
            const [options, run] = b ? [a, b] : [{}, a];
            if (options.ifAvailable && held.has(name)) return run(null);
            held.add(name);
            try {
                return await run({ name });
            } finally {
                held.delete(name);
            }
        },
    };
    vi.stubGlobal('navigator', { storage, locks });
    return { files, held, state, storage };
}

describe('a download through the browser storage', () => {
    const saved: { href: string; download: string }[] = [];
    const revoke = vi.fn();

    beforeEach(() => {
        vi.useFakeTimers();
        saved.length = 0;
        revoke.mockClear();
        vi.stubGlobal('URL', { createObjectURL: () => 'blob:it', revokeObjectURL: revoke });
        vi.stubGlobal('document', {
            createElement: () => {
                const anchor: any = { click: () => saved.push({ href: anchor.href, download: anchor.download }), remove: () => undefined };
                return anchor;
            },
            body: { appendChild: () => undefined },
        });
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    const write = (at: number, length: number) => ({ type: 'write' as const, position: at, data: new Uint8Array(length) });

    it('saves the file once it is whole, and keeps it until the browser has copied it', async () => {
        const { files, held } = fake_browser();
        const target = await store_in_browser('disk.img', 600 * MiB);
        await target.write(write(0, 10));
        expect(saved).toEqual([]);

        await target.close();
        expect(saved).toEqual([{ href: 'blob:it', download: 'disk.img' }]);

        // A minute, and a tenth of a second for each MiB.
        await vi.advanceTimersByTimeAsync(119_000);
        expect(files.size).toBe(1);
        expect(held.size).toBe(1);
        expect(revoke).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(2_000);
        expect(files.size).toBe(0);
        expect(held.size).toBe(0);
        expect(revoke).toHaveBeenCalledWith('blob:it');
    });

    it('leaves nothing behind when it is aborted', async () => {
        const { files, held } = fake_browser();
        const target = await store_in_browser('disk.img', 100 * MiB);
        await target.write(write(0, 10));
        await target.abort();
        await vi.runAllTimersAsync();

        expect(files.size).toBe(0);
        expect(held.size).toBe(0);
        expect(saved).toEqual([]);
    });

    it('asks for more room only when the file needs it', async () => {
        const { state, storage } = fake_browser(200 * MiB);
        await store_in_browser('small.img', 100 * MiB);
        expect(storage.persist).not.toHaveBeenCalled();

        state.granted = 5000 * MiB;
        await store_in_browser('big.img', 4000 * MiB);
        expect(storage.persist).toHaveBeenCalledTimes(1);
    });

    it('says how much room there is when that is not enough', async () => {
        const { files } = fake_browser(200 * MiB);
        const err = await store_in_browser('big.img', 4000 * MiB).catch((e) => e);
        expect(err).toBeInstanceOf(NotEnoughRoom);
        expect(err.available).toBe(200 * MiB);
        expect(files.size).toBe(0);
    });

    it('removes what a closed tab left, and nothing another tab still uses', async () => {
        const { files, held, state } = fake_browser();
        state.folder = true;
        files.set('left', { bytes: 1, lastModified: Date.now() - 2 * HOUR });
        files.set('just-left', { bytes: 1, lastModified: Date.now() });
        files.set('in-use', { bytes: 1, lastModified: Date.now() - 2 * HOUR });
        held.add('phirepass-downloads/in-use');

        await remove_leftovers();
        expect([...files.keys()]).toEqual(['just-left', 'in-use']);
    });

    it('has nothing to remove, and does not fail, where there is no storage', async () => {
        vi.stubGlobal('navigator', {});
        await expect(remove_leftovers()).resolves.toBeUndefined();
        await expect(store_in_browser('a', 1)).rejects.toThrow();
    });
});
