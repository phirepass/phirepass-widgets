import { describe, it, expect } from 'vitest';
import { send_windowed } from './upload';

/** A transmit whose acks the test resolves or rejects by index. */
function harness() {
    const sent: number[] = [];
    const acks = new Map<number, { resolve: () => void; reject: (e: Error) => void }>();
    let peak = 0;
    const transmit = (index: number) => {
        sent.push(index);
        return new Promise<void>((resolve, reject) => {
            acks.set(index, {
                resolve: () => {
                    acks.delete(index);
                    resolve();
                },
                reject: (e) => {
                    acks.delete(index);
                    reject(e);
                },
            });
            peak = Math.max(peak, acks.size);
        });
    };
    return { sent, acks, transmit, peak: () => peak };
}

const flush = async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setTimeout(r, 0));
};

describe('send_windowed', () => {
    it('fills the window without waiting, then sends one more per ack', async () => {
        const h = harness();
        const done = send_windowed(20, 8, async (i) => i, h.transmit, () => false);
        await flush();
        expect(h.sent).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);

        h.acks.get(0)!.resolve();
        await flush();
        expect(h.sent).toHaveLength(9);

        while (h.acks.size > 0) {
            h.acks.get(Math.min(...h.acks.keys()))!.resolve();
            await flush();
        }
        await done;
        expect(h.sent).toEqual([...Array(20).keys()]);
        expect(h.peak()).toBe(8);
    });

    it('sends in index order even when preparing an item is slow for some', async () => {
        const h = harness();
        const prepare = (i: number) =>
            new Promise<number>((r) => setTimeout(() => r(i), i % 2 === 0 ? 5 : 0));
        const done = send_windowed(6, 8, prepare, (i) => {
            const p = h.transmit(i);
            h.acks.get(i)!.resolve();
            return p;
        }, () => false);
        await done;
        expect(h.sent).toEqual([0, 1, 2, 3, 4, 5]);
    });

    it('stops sending at the first failed ack and rejects with it', async () => {
        const h = harness();
        const done = send_windowed(20, 4, async (i) => i, h.transmit, () => false);
        const outcome = done.catch((e) => e);
        await flush();
        h.acks.get(1)!.reject(new Error('disk full'));
        await flush();
        // The other acks in flight still settle before it gives up.
        for (const index of [...h.acks.keys()]) h.acks.get(index)!.resolve();
        expect(((await outcome) as Error).message).toBe('disk full');
        expect(h.sent).toEqual([0, 1, 2, 3]);
    });

    it('stops when cancelled', async () => {
        const h = harness();
        let cancelled = false;
        const outcome = send_windowed(20, 2, async (i) => i, h.transmit, () => cancelled).catch((e) => e);
        await flush();
        cancelled = true;
        h.acks.get(0)!.resolve();
        h.acks.get(1)!.resolve();
        expect(((await outcome) as Error).message).toBe('Upload cancelled');
        expect(h.sent).toEqual([0, 1]);
    });
});
