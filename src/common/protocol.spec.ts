import { describe, expect, it } from 'vitest';
import { ProtocolMessageType, waking_message } from './protocol';

describe('a sleeping phone', () => {
    it('says the phone is being woken and how long it may take', () => {
        expect(ProtocolMessageType.NodeWaking).toBe('NodeWaking');
        expect(
            waking_message({ node_id: 'n', seconds: 30, type: 'NodeWaking' }),
        ).toBe('Waking the phone, this can take up to 30 seconds…');
    });
});
