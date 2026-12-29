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

/**
 * Three toolbar icons are an <img> and "New folder" is an inline <svg>. A size
 * given to only one of the two left that icon 14px beside 17px ones in the touch
 * layout, and about 2px too high everywhere.
 */
describe('phirepass-sftp-client toolbar icons', () => {
    it('sizes img and svg icons together, in both layouts', () => {
        const wide = css.slice(css.indexOf('.navigation {'), css.indexOf('.action.disconnect {'));
        expect(wide).toMatch(/img,\s*svg\s*\{\s*height:\s*14px;\s*width:\s*14px;\s*display:\s*block;/);

        expect(css).toMatch(
            /\.navigation \.action img,\s*:host \.listing main \.navigation \.action svg\s*\{\s*height:\s*17px;\s*width:\s*17px;/,
        );
    });
});
