import { describe, it, expect } from 'vitest';
import { FitToWidget, fit_within } from './phirepass-rdp.fit';

describe('fit_within', () => {
    it('keeps a desktop that already matches the widget at its own size', () => {
        expect(fit_within({ width: 1154, height: 1124 }, { width: 1154, height: 1124 })).toEqual({
            width: 1154,
            height: 1124,
        });
    });

    it('letterboxes a wider desktop rather than cropping it', () => {
        expect(fit_within({ width: 1000, height: 1000 }, { width: 1920, height: 1080 })).toEqual({
            width: 1000,
            height: 562,
        });
    });

    it('scales a small desktop up, as the client’s own fit does', () => {
        expect(fit_within({ width: 1600, height: 1200 }, { width: 800, height: 600 })).toEqual({
            width: 1600,
            height: 1200,
        });
    });

    it('has no answer while either side has no area', () => {
        expect(fit_within({ width: 0, height: 0 }, { width: 800, height: 600 })).toBeUndefined();
        expect(fit_within({ width: 800, height: 600 }, { width: 0, height: 0 })).toBeUndefined();
    });
});

describe('FitToWidget', () => {
    /**
     * A stand-in for `iron-remote-desktop`: an open shadow root holding the
     * same `.screen-viewer > canvas` the real client renders, with the canvas
     * sized to the remote desktop.
     */
    function client(box: { width: number; height: number }, desktop: { width: number; height: number }) {
        const el = document.createElement('div');
        const root = el.attachShadow({ mode: 'open' });
        const viewer = document.createElement('div');
        viewer.className = 'screen-viewer';
        const canvas = document.createElement('canvas');
        canvas.width = desktop.width;
        canvas.height = desktop.height;
        viewer.appendChild(canvas);
        root.appendChild(viewer);
        el.getBoundingClientRect = () => ({ ...box, x: 0, y: 0, top: 0, left: 0, right: box.width, bottom: box.height }) as DOMRect;
        return { el, root, canvas };
    }

    it('sizes the desktop to the widget, not to the window corner beyond it', () => {
        // The reported case: a 1154×1124 widget inside a padded panel. The
        // client's own fit scaled to the window and came out ~17px larger.
        const { el, root } = client({ width: 1154, height: 1124 }, { width: 1154, height: 1124 });

        new FitToWidget(el).apply();

        expect(el.style.getPropertyValue('--phirepass-fit-width')).toBe('1154px');
        expect(el.style.getPropertyValue('--phirepass-fit-height')).toBe('1124px');
        const style = root.getElementById('phirepass-fit');
        expect(style?.textContent).toContain('.screen-viewer');
        expect(style?.textContent).toContain('var(--phirepass-fit-height) !important');
    });

    it('installs its stylesheet once, however often it reapplies', () => {
        const { el, root } = client({ width: 800, height: 600 }, { width: 800, height: 600 });
        const fit = new FitToWidget(el);

        fit.apply();
        fit.apply();
        fit.start();

        expect(root.querySelectorAll('style').length).toBe(1);
        fit.stop();
    });

    it('follows the desktop when the host changes its resolution', () => {
        const { el, canvas } = client({ width: 1000, height: 1000 }, { width: 1000, height: 1000 });
        const fit = new FitToWidget(el);
        fit.apply();

        canvas.width = 1920;
        canvas.height = 1080;
        fit.apply();

        expect(el.style.getPropertyValue('--phirepass-fit-width')).toBe('1000px');
        expect(el.style.getPropertyValue('--phirepass-fit-height')).toBe('562px');
    });

    it('leaves the client alone until there is something to fit', () => {
        const { el, root } = client({ width: 0, height: 0 }, { width: 800, height: 600 });

        new FitToWidget(el).apply();

        // A `var()` with nothing behind it would collapse the viewer to `auto`.
        expect(root.getElementById('phirepass-fit')).toBeNull();
        expect(el.style.getPropertyValue('--phirepass-fit-width')).toBe('');
    });
});
