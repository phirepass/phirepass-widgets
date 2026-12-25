// Large downloads in a browser without `showSaveFilePicker` (Firefox, Safari).
//
// The file is written to the browser's own storage for this site (the origin
// private file system) as it arrives, and saved from there once it is whole,
// so the tab never holds it. It takes its size on disk twice for a moment.

import type { DownloadWritable } from './download';

const FOLDER = 'phirepass-downloads';

/** How long a finished file stays for the browser to copy it out, which it never reports. */
const SAVE_GRACE_MS = 60_000;
/** Added for each MiB of the file: a disk that copies 10 MiB/s has time to finish. */
const SAVE_GRACE_MS_PER_MIB = 100;

/** A file a closed tab left behind is removed once it is this old. */
const LEFTOVER_AGE_MS = 60 * 60 * 1000;

/** The browser offers this site less room than the file needs. */
export class NotEnoughRoom extends Error {
    constructor(readonly available: number) {
        super('not enough room in the browser storage');
        this.name = 'NotEnoughRoom';
    }
}

/** Every file being written or saved holds the lock of its name, so no other tab removes it. */
const lock_name = (name: string) => `${FOLDER}/${name}`;

async function hold(name: string): Promise<() => void> {
    let release!: () => void;
    const done = new Promise<void>((resolve) => (release = resolve));
    await new Promise<void>((held, refused) => {
        navigator.locks
            .request(lock_name(name), () => {
                held();
                return done;
            })
            .catch(refused);
    });
    return release;
}

async function room(): Promise<number> {
    const { quota = 0, usage = 0 } = await navigator.storage.estimate();
    return Math.max(0, quota - usage);
}

async function make_room(size: number) {
    if ((await room()) >= size) {
        return;
    }
    // Firefox gives a site 10 GiB, and half the disk once the user agrees to this.
    await navigator.storage.persist();
    const available = await room();
    if (available < size) {
        throw new NotEnoughRoom(available);
    }
}

function save_as(file: File, filename: string): () => void {
    const url = URL.createObjectURL(file);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    return () => URL.revokeObjectURL(url);
}

/**
 * A place for `size` bytes in the browser's storage. Closing it saves the file
 * as `filename`; aborting it leaves nothing behind.
 *
 * Rejects with `NotEnoughRoom`, or with whatever the browser says where it has
 * no such storage: a private window, a page not served over HTTPS, or Safari
 * before 26.
 */
export async function store_in_browser(filename: string, size: number): Promise<DownloadWritable> {
    const root = await navigator.storage.getDirectory();
    const folder = await root.getDirectoryHandle(FOLDER, { create: true });
    await remove_leftovers();
    await make_room(size);

    const name = crypto.randomUUID();
    const release = await hold(name);
    const remove = async () => {
        await folder.removeEntry(name).catch(() => undefined);
        release();
    };

    try {
        const handle = await folder.getFileHandle(name, { create: true });
        const writable = await handle.createWritable();
        return {
            write: (data) => writable.write(data as unknown as FileSystemWriteChunkType),
            close: async () => {
                await writable.close();
                const revoke = save_as(await handle.getFile(), filename);
                const grace = SAVE_GRACE_MS + (size / (1024 * 1024)) * SAVE_GRACE_MS_PER_MIB;
                setTimeout(() => {
                    revoke();
                    void remove();
                }, grace);
            },
            abort: async (reason) => {
                await writable.abort(reason).catch(() => undefined);
                await remove();
            },
        };
    } catch (err) {
        await remove();
        throw err;
    }
}

/** Removes what tabs closed in the middle of a download left behind. */
export async function remove_leftovers(): Promise<void> {
    try {
        const root = await navigator.storage.getDirectory();
        const folder = await root.getDirectoryHandle(FOLDER);
        const files: [string, FileSystemFileHandle][] = [];
        for await (const entry of (folder as any).entries()) {
            files.push(entry);
        }
        for (const [name, handle] of files) {
            if (Date.now() - (await handle.getFile()).lastModified < LEFTOVER_AGE_MS) {
                continue;
            }
            await navigator.locks.request(lock_name(name), { ifAvailable: true }, async (lock) => {
                if (lock) {
                    await folder.removeEntry(name);
                }
            });
        }
    } catch {
        // No storage here, or nothing in it.
    }
}
