import type { DesktopSize } from '@devolutions/iron-remote-desktop';

/**
 * Sizes the remote desktop to the widget, for `scale = 'fit'`.
 *
 * `iron-remote-desktop` does its own "fit", but measures the wrong box: it
 * scales the canvas to the space between the element's top-left corner and the
 * bottom-right corner of the **browser window** (`window.innerWidth - rect.x`,
 * `window.innerHeight - rect.y`), not to the element. Anywhere the widget does
 * not reach the window's corner — a padded panel, a sidebar, anything below or
 * to the right of it — the desktop comes out larger than the widget and the
 * widget's `overflow: hidden` crops it: the taskbar goes first. It is still
 * that way in 0.12.0.
 *
 * The client's shadow root is open, and its size is set as inline styles on
 * `.screen-viewer`, so the fix is a stylesheet in that root that takes the size
 * from two custom properties this class keeps up to date. The canvas stays at
 * 100% of the viewer, and the client maps the mouse through the canvas's
 * on-screen box, so pointer positions stay right at any scale.
 */

const WIDTH_VAR = '--phirepass-fit-width';
const HEIGHT_VAR = '--phirepass-fit-height';

/** Present once per client, so a reconnect never stacks a second copy. */
const STYLE_ID = 'phirepass-fit';

const STYLE = `
.screen-viewer {
    width: var(${WIDTH_VAR}) !important;
    height: var(${HEIGHT_VAR}) !important;
    min-width: 0 !important;
    min-height: 0 !important;
    max-width: none !important;
    max-height: none !important;
}`;

/**
 * The largest size with the desktop's aspect ratio that fits inside `box`, in
 * whole pixels. Scales up as well as down, as the client's own fit does.
 * `undefined` while either side has no area — a hidden widget, or a canvas
 * that has not been sized yet.
 */
export function fit_within(box: DesktopSize, desktop: DesktopSize): DesktopSize | undefined {
    if (!(box.width > 0 && box.height > 0 && desktop.width > 0 && desktop.height > 0)) {
        return undefined;
    }

    const scale = Math.min(box.width / desktop.width, box.height / desktop.height);
    return {
        width: Math.floor(desktop.width * scale),
        height: Math.floor(desktop.height * scale),
    };
}

export class FitToWidget {
    private resizeObserver?: ResizeObserver;
    private canvasObserver?: MutationObserver;

    constructor(private readonly client: HTMLElement) {}

    /**
     * Applies the fit now and again whenever the widget or the desktop changes
     * size: a resize of the panel, and the host answering a resize — which is
     * what changes the canvas's own `width`/`height`.
     */
    start() {
        this.stop();
        this.apply();

        if (typeof ResizeObserver !== 'undefined') {
            this.resizeObserver = new ResizeObserver(() => this.apply());
            this.resizeObserver.observe(this.client);
        }

        const canvas = this.canvas();
        if (canvas && typeof MutationObserver !== 'undefined') {
            this.canvasObserver = new MutationObserver(() => this.apply());
            this.canvasObserver.observe(canvas, { attributes: true, attributeFilter: ['width', 'height'] });
        }
    }

    stop() {
        this.resizeObserver?.disconnect();
        this.resizeObserver = undefined;
        this.canvasObserver?.disconnect();
        this.canvasObserver = undefined;
    }

    /** Recomputes the fit. Leaves the client's own sizing alone until it can. */
    apply() {
        const canvas = this.canvas();
        const root = this.client.shadowRoot;
        if (!canvas || !root) {
            return;
        }

        const rect = this.client.getBoundingClientRect();
        const size = fit_within(
            { width: rect.width, height: rect.height },
            { width: canvas.width, height: canvas.height },
        );
        if (!size) {
            return;
        }

        this.client.style.setProperty(WIDTH_VAR, `${size.width}px`);
        this.client.style.setProperty(HEIGHT_VAR, `${size.height}px`);

        // Only once the properties hold a size: a `var()` with nothing behind
        // it computes to `auto`, which would collapse the viewer instead.
        if (!root.getElementById(STYLE_ID)) {
            const style = document.createElement('style');
            style.id = STYLE_ID;
            style.textContent = STYLE;
            root.appendChild(style);
        }
    }

    private canvas(): HTMLCanvasElement | null {
        return this.client.shadowRoot?.querySelector('canvas') ?? null;
    }
}
