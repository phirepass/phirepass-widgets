import { describe, expect, it } from 'vitest';
import { ProtocolMessageType, session_latency, waking_message } from './protocol';

describe('a sleeping phone', () => {
    it('says the phone is being woken and how long it may take', () => {
        expect(ProtocolMessageType.NodeWaking).toBe('NodeWaking');
        expect(
            waking_message({ node_id: 'n', seconds: 30, type: 'NodeWaking' }),
        ).toBe('Waking the phone, this can take up to 30 seconds…');
    });
});

describe('session latency', () => {
    const web = { type: 'SessionLatency', node_id: 'n', sid: 7 } as const;

    it('adds the two halves', () => {
        expect(ProtocolMessageType.SessionLatency).toBe(web.type);
        expect(session_latency({ ...web, browser_ms: 24, node_ms: 14 })).toEqual({
            totalMs: 38,
            browserMs: 24,
            nodeMs: 14,
        });
    });

    // The channel gives a missing half as undefined, and JSON would as null.
    it('gives no total while a half is missing', () => {
        expect(session_latency({ ...web, browser_ms: 24 })).toEqual({ totalMs: null, browserMs: 24, nodeMs: null });
        expect(session_latency({ ...web, browser_ms: null, node_ms: 14 })).toEqual({
            totalMs: null,
            browserMs: null,
            nodeMs: 14,
        });
    });
});
