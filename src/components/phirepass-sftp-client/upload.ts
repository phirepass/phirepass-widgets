// Kept out of phirepass-sftp-client.tsx: a module with a @Component may export
// nothing else.

/** Bytes per upload chunk. The agent accepts any size up to what was announced. */
export const UPLOAD_CHUNK_BYTES = 64 * 1024;

/**
 * Chunks allowed in flight without an ack, the mirror of the agent's download
 * window (`PIPELINE_WINDOW_SIZE`). Throughput is roughly
 * window × chunk ÷ round trip, so 8 × 64 KiB at 100 ms is about 5 MB/s, where
 * waiting for every ack gave 640 KB/s. The server's per-socket byte budget
 * (8 MiB) bounds the queue well above this.
 *
 * Order is safe: the browser socket, the server's forward to the node, the
 * agent's reader loop and the SFTP session loop each preserve it, and the
 * agent refuses any chunk but the next one (PHSS-REL-002), so a reordering
 * would fail the upload rather than corrupt it.
 */
export const UPLOAD_WINDOW = 8;

/**
 * Send `total` items with at most `window` unacknowledged at once.
 *
 * `prepare(i)` runs first and in order, and is awaited before `transmit(i)`,
 * so items go out strictly in index order even though preparing one (reading
 * a slice of the file) is asynchronous. `transmit` must send synchronously and
 * return the promise of that item's ack.
 *
 * Stops sending at the first failed ack, or when `cancelled()` turns true,
 * and rejects with that failure once every ack already in flight has settled,
 * so no rejection is left unobserved.
 */
export async function send_windowed<T>(
    total: number,
    window: number,
    prepare: (index: number) => Promise<T>,
    transmit: (index: number, item: T) => Promise<void>,
    cancelled: () => boolean,
): Promise<void> {
    const in_flight = new Set<Promise<void>>();
    let failure: { error: unknown } | undefined;

    const settle_all = async () => {
        while (in_flight.size > 0) {
            await Promise.race(in_flight);
        }
    };

    for (let index = 0; index < total; index += 1) {
        while (in_flight.size >= window && !failure) {
            await Promise.race(in_flight);
        }

        if (failure) {
            break;
        }
        if (cancelled()) {
            failure = { error: new Error('Upload cancelled') };
            break;
        }

        const item = await prepare(index);

        // Re-checked: the user may have cancelled while the slice was read.
        if (failure) {
            break;
        }
        if (cancelled()) {
            failure = { error: new Error('Upload cancelled') };
            break;
        }

        const ack: Promise<void> = transmit(index, item).then(
            () => {
                in_flight.delete(ack);
            },
            (error: unknown) => {
                in_flight.delete(ack);
                failure ??= { error };
            },
        );
        in_flight.add(ack);
    }

    await settle_all();

    if (failure) {
        throw failure.error;
    }
}
