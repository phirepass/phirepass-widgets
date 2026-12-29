import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The spec environment has no layout engine, so this checks the rules rather
 * than the pixels. Measured in Chrome at 1275x815 with 17px rows, the fit gives
 * 47 rows and 16px over: one band under the session before these rules, 8px
 * above and 8px below with them.
 */
const css = readFileSync(fileURLToPath(new URL('./phirepass-terminal.css', import.meta.url)), 'utf8');

function block(selector: string): string {
    const start = css.indexOf(`${selector} {`);
    expect(start).toBeGreaterThanOrEqual(0);
    return css.slice(start, css.indexOf('}', start));
}

describe('phirepass-terminal leftover height', () => {
    it('is split above and below the session', () => {
        const container = block(':host #ccc');
        expect(container).toMatch(/display:\s*flex/);
        expect(container).toMatch(/flex-direction:\s*column/);
        expect(container).toMatch(/justify-content:\s*safe center/);
    });

    it('is not taken up by stretching or shrinking the session', () => {
        expect(block(':host #ccc > .xterm')).toMatch(/flex:\s*none/);
    });
});
