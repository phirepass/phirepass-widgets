import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The spec environment has no layout engine, so this checks the rule rather
 * than the pixels: a host sized at 100% that also draws a border has to count
 * that border inside the 100%. Measured in Chrome inside the dashboard's
 * session panel, the content-box host came out 2px taller and wider than its
 * slot, and the panel's `overflow: hidden` cropped its bottom and right edge.
 */
const css = readFileSync(fileURLToPath(new URL('./phirepass-sftp-client.css', import.meta.url)), 'utf8');

function hostBlock(): string {
    const start = css.indexOf(':host {');
    expect(start).toBeGreaterThanOrEqual(0);
    // Up to the first nested rule: the host's own declarations.
    return css.slice(start, css.indexOf('{', start + ':host {'.length));
}

describe('phirepass-sftp-client host box', () => {
    it('fills its slot with the border counted inside', () => {
        const host = hostBlock();
        expect(host).toMatch(/height:\s*100%/);
        expect(host).toMatch(/width:\s*100%/);
        expect(host).toMatch(/border:\s*1px/);
        expect(host).toMatch(/box-sizing:\s*border-box/);
    });
});
