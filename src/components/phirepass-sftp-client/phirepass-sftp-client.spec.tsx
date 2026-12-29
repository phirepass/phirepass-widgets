import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, h } from '@stencil/vitest';

vi.mock('phirepass-channel', () => {
    return {
        __esModule: true,
        default: vi.fn(),
        ErrorType: {
            Generic: 0,
            Authentication: 10,
            RequiresUsername: 100,
            RequiresPassword: 110,
            RequiresUsernamePassword: 120,
        },
        Channel: vi.fn(function (this: any) {
            this.is_connected = vi.fn(() => false);
            this.connect = vi.fn();
            this.disconnect = vi.fn();
            this.stop_heartbeat = vi.fn();
            this.start_heartbeat = vi.fn();
            this.on_connection_open = vi.fn();
            this.on_connection_close = vi.fn();
            this.on_connection_error = vi.fn();
            this.on_connection_message = vi.fn();
            this.on_protocol_message = vi.fn();
            this.open_sftp_tunnel = vi.fn();
            this.send_sftp_list_data = vi.fn();
            this.send_sftp_mkdir = vi.fn();
            this.send_sftp_rename = vi.fn();
            this.send_sftp_chmod = vi.fn();
            this.send_sftp_remove = vi.fn();
            this.send_sftp_read_file = vi.fn();
            this.send_sftp_write_file = vi.fn();
            this.send_sftp_cancel_upload = vi.fn();
            this.send_sftp_cancel_download = vi.fn();
        }),
    };
});

import './phirepass-sftp-client';
import { NotEnoughRoom } from './browser-storage';
import { ProtocolMessageError, SFTPListItem } from '../../common/protocol';

function entry(
    name: string,
    kind: SFTPListItem['kind'],
    over: Partial<SFTPListItem['attributes']> = {},
    path = '/srv',
): SFTPListItem {
    return {
        name,
        path,
        kind,
        items: [],
        attributes: {
            size: 0,
            uid: 0,
            user: 'root',
            gid: 0,
            group: 'root',
            permissions: 0,
            atime: 0,
            modified: 0,
            ...over,
        },
    };
}

async function mount() {
    const { root, waitForChanges } = await render(
        h('phirepass-sftp-client', { nodeId: 'node-1', serviceId: 'svc-1', token: 't' }),
    );
    return { el: root as any, waitForChanges };
}

describe('phirepass-sftp-client', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it('renders with shadow DOM', async () => {
        const { el } = await mount();
        expect(el.shadowRoot!.querySelector('.listing')).toBeTruthy();
    });

    describe('paths', () => {
        it('does not double the separator at the root', async () => {
            const { el } = await mount();
            expect(el.join_path('/', 'etc')).toBe('/etc');
            expect(el.join_path('', 'etc')).toBe('/etc');
            expect(el.join_path('/srv', 'app')).toBe('/srv/app');
            expect(el.join_path('/srv/', 'app')).toBe('/srv/app');
        });

        it('builds an entry path from its parent directory', async () => {
            const { el } = await mount();
            expect(el.item_path(entry('app.log', 'File', {}, '/var/log'))).toBe('/var/log/app.log');
            expect(el.item_path(entry('etc', 'Folder', {}, '/'))).toBe('/etc');
        });
    });

    describe('path', () => {
        it('starts over at its end in another folder, and opens the folder clicked', async () => {
            const { el, waitForChanges } = await mount();
            const open = async (path: string) => {
                el.handle_sftp_list_items({
                    type: 'SFTPListItems',
                    path,
                    sid: 1,
                    dir: { ...entry('x', 'Folder', {}, path), items: [] },
                });
                await waitForChanges();
                return el.shadowRoot!.querySelector('.breadcrumbs') as HTMLElement;
            };

            const first = await open('/srv/app');
            const labels = Array.from(first.querySelectorAll('.path .breadcrumb'), (crumb) => crumb.textContent);
            expect(labels).toEqual(['/', 'srv', 'app']);

            // The same folder keeps the element, and where it was scrolled to.
            expect(await open('/srv/app')).toBe(first);
            const second = await open('/srv/app/logs');
            expect(second).not.toBe(first);
            expect(el.shadowRoot!.querySelectorAll('.breadcrumbs')).toHaveLength(1);

            el.session_id = 1;
            second.querySelectorAll<HTMLElement>('.breadcrumb')[1].click();
            expect(el.channel.send_sftp_list_data).toHaveBeenLastCalledWith('node-1', 1, '/srv');
        });
    });

    describe('file sizes', () => {
        it('counts in decimal units, as the labels say', async () => {
            const { el } = await mount();
            expect(el.format_size(undefined)).toBe('-');
            expect(el.format_size(0)).toBe('0 B');
            expect(el.format_size(999)).toBe('999 B');
            expect(el.format_size(1000)).toBe('1.00 KB');
            expect(el.format_size(1024)).toBe('1.02 KB');
            // Shown as "600.5 MB" when this divided by 1024.
            expect(el.format_size(629_669_888)).toBe('629.7 MB');
            expect(el.format_size(5_000_000_000)).toBe('5.00 GB');
        });

        it('moves to the next unit instead of showing 1000 of one', async () => {
            const { el } = await mount();
            expect(el.format_size(999_900)).toBe('999.9 KB');
            expect(el.format_size(999_999)).toBe('1.00 MB');
            expect(el.format_size(999_999_999)).toBe('1.00 GB');
        });

        it('shows them in the listing', async () => {
            const { el, waitForChanges } = await mount();
            el.listing = [entry('game.chd', 'File', { size: 629_669_888 })];
            el.show_content = true;
            await waitForChanges();
            const cells = el.shadowRoot!.querySelectorAll('tbody tr td');
            expect(cells[1].textContent).toBe('629.7 MB');
        });
    });

    describe('name validation', () => {
        it('rejects names the remote or the path grammar would', async () => {
            const { el } = await mount();
            expect(el.invalid_name('')).toBeTruthy();
            expect(el.invalid_name('.')).toBeTruthy();
            expect(el.invalid_name('..')).toBeTruthy();
            expect(el.invalid_name('a/b')).toBeTruthy();
        });

        it('accepts an ordinary name', async () => {
            const { el } = await mount();
            expect(el.invalid_name('deploy.sh')).toBe('');
        });
    });

    describe('listing order', () => {
        it('keeps folders above files whichever way the sort runs', async () => {
            const { el } = await mount();
            el.listing = [entry('zeta.txt', 'File'), entry('alpha', 'Folder')];

            expect(el.visible_listing().map((i: SFTPListItem) => i.name)).toEqual(['alpha', 'zeta.txt']);

            el.sort_asc = false;
            expect(el.visible_listing().map((i: SFTPListItem) => i.name)).toEqual(['alpha', 'zeta.txt']);
        });

        it('sorts by size when asked', async () => {
            const { el } = await mount();
            el.listing = [entry('big', 'File', { size: 900 }), entry('small', 'File', { size: 10 })];

            el.sort_key = 'size';
            expect(el.visible_listing().map((i: SFTPListItem) => i.name)).toEqual(['small', 'big']);

            el.sort_asc = false;
            expect(el.visible_listing().map((i: SFTPListItem) => i.name)).toEqual(['big', 'small']);
        });

        it('filters case-insensitively without touching the listing', async () => {
            const { el } = await mount();
            el.listing = [entry('README.md', 'File'), entry('deploy.sh', 'File')];
            el.filter = 'readme';

            expect(el.visible_listing().map((i: SFTPListItem) => i.name)).toEqual(['README.md']);
            expect(el.listing).toHaveLength(2);
        });
    });

    describe('long listings (PHSS-PERF-003)', () => {
        /** Hands the widget a listing of `count` files as the channel would. */
        async function listed(count: number, over: { path?: string; truncated?: boolean } = {}) {
            const mounted = await mount();
            const list = async (n: number, { path = '/srv', truncated = undefined as boolean | undefined } = {}) => {
                const items = Array.from({ length: n }, (_, i) => entry(`f${i}`, 'File', {}, path));
                const web = { type: 'SFTPListItems', sid: 1, path, dir: { ...entry('srv', 'Folder'), items }, truncated };
                mounted.el.channel.on_protocol_message.mock.calls[0][0]({ data: { web } });
                await mounted.waitForChanges();
            };
            await list(count, over);
            const all = (selector: string) => [...mounted.el.shadowRoot!.querySelectorAll(selector)] as HTMLElement[];
            return { ...mounted, list, names: () => all('tbody .name').map((el) => el.textContent), notes: () => all('tr.note'), all };
        }

        it('draws a short folder whole and adds nothing to it', async () => {
            const { names, notes } = await listed(500);
            expect(names()).toHaveLength(500);
            expect(notes()).toHaveLength(0);
        });

        it('draws a long one a page at a time, in order', async () => {
            const { names, notes, all, waitForChanges } = await listed(1100);
            expect(names()).toHaveLength(500);
            expect(names()[499]).toBe('f499');
            expect(notes()[0].textContent).toContain(`Showing 500 of ${(1100).toLocaleString()}`);

            all('.show-more')[0].click();
            await waitForChanges();
            expect(names()).toHaveLength(1000);
            expect(all('.show-more')[0].textContent).toBe('Show 100 more');

            all('.show-more')[0].click();
            await waitForChanges();
            expect(names()).toHaveLength(1100);
            expect(notes()).toHaveLength(0);
        });

        it('filters and sorts what is not drawn too', async () => {
            const { el, names, waitForChanges } = await listed(1100);
            el.filter = 'f1099';
            await waitForChanges();
            expect(names()).toEqual(['f1099']);

            el.filter = '';
            el.toggle_sort('name');
            await waitForChanges();
            expect(names()[0]).toBe('f1099');
        });

        it('keeps the rows shown through a refresh, and starts over in another folder', async () => {
            const { names, all, list, waitForChanges } = await listed(1100);
            all('.show-more')[0].click();
            await waitForChanges();

            await list(1100);
            expect(names()).toHaveLength(1000);
            await list(1100, { path: '/etc' });
            expect(names()).toHaveLength(500);
        });

        it('says when the agent left entries out, and stops when it no longer does', async () => {
            const { notes, list } = await listed(3, { truncated: true });
            expect(notes()).toHaveLength(1);
            expect(notes()[0].textContent).toContain('Only 3 of its entries are here');

            await list(3);
            expect(notes()).toHaveLength(0);
        });

        it('sorts a listing once, not on every render', async () => {
            const { el } = await listed(3);
            const rows = el.visible_listing();
            expect(el.visible_listing()).toBe(rows);
            el.listing = [...el.listing];
            expect(el.visible_listing()).not.toBe(rows);
        });
    });

    describe('permissions dialog', () => {
        it('toggles a bit without disturbing the others', async () => {
            const { el } = await mount();
            el.chmod_mode = 0o644;

            el.toggle_chmod_bit(0o100);
            expect(el.chmod_mode).toBe(0o744);

            el.toggle_chmod_bit(0o100);
            expect(el.chmod_mode).toBe(0o644);
        });

        it('takes an octal string and rejects anything else', async () => {
            const { el } = await mount();

            el.on_chmod_octal_input('755');
            expect(el.chmod_mode).toBe(0o755);
            expect(el.chmod_error).toBe('');

            el.on_chmod_octal_input('9');
            expect(el.chmod_mode).toBe(0o755);
            expect(el.chmod_error).toBeTruthy();
        });
    });

    describe('editor decoding', () => {
        it('accepts UTF-8 text', async () => {
            const { el } = await mount();
            const text = 'héllo\n';
            expect(el.decode_text(new TextEncoder().encode(text))).toBe(text);
        });

        it('refuses a file with a null byte rather than mangling it', async () => {
            const { el } = await mount();
            expect(() => el.decode_text(new Uint8Array([0x7f, 0x45, 0x00, 0x4c]))).toThrow(/binary/i);
        });

        it('refuses invalid UTF-8', async () => {
            const { el } = await mount();
            expect(() => el.decode_text(new Uint8Array([0xff, 0xfe, 0x41]))).toThrow(/UTF-8/);
        });
    });

    // Web frame 122, on the handler the widget gave its channel.
    it('passes the session latency on as latencyChanged', async () => {
        const { root } = await render(h('phirepass-sftp-client', { nodeId: 'node-1', serviceId: 'svc-1', token: 't' }));
        const seen: unknown[] = [];
        root.addEventListener('latencyChanged', (e: Event) => seen.push((e as CustomEvent).detail));

        const [on_message] = (root as any).channel.on_protocol_message.mock.calls.at(-1);
        on_message({
            version: 1,
            encoding: 'MessagePack',
            data: { web: { type: 'SessionLatency', node_id: 'node-1', sid: 7, browser_ms: 24, node_ms: 14 } },
        });

        expect(seen).toEqual([{ totalMs: 38, browserMs: 24, nodeMs: 14 }]);
    });

    describe('a refused session', () => {
        it('reports an error before the session opened, and says it is not connected', async () => {
            const { el } = await mount();
            const states: unknown[] = [];
            el.addEventListener('connectionStateChanged', (e: CustomEvent) => states.push(e.detail));

            el.handle_error({ type: 'Error', kind: ProtocolMessageError.Generic, message: 'The phone denied this session.' });

            expect(el.status).toBe('Not connected');
            expect(el.show_error).toBe(true);
            expect(states).toHaveLength(1);
            const [state, cause] = states[0] as [string, Error];
            expect(state).toBe('error');
            expect(cause.message).toBe('The phone denied this session.');
        });

        it('leaves an open session connected when a later error arrives', async () => {
            const { el } = await mount();
            el.session_id = 7;
            el.status = 'Connected';
            const states: unknown[] = [];
            el.addEventListener('connectionStateChanged', (e: CustomEvent) => states.push(e.detail));

            el.handle_error({ type: 'Error', kind: ProtocolMessageError.Generic, message: 'No such file' });

            expect(el.status).toBe('Connected');
            expect(states).toHaveLength(0);
        });
    });

    describe('operation round trip', () => {
        it('resolves when the matching result arrives', async () => {
            const { el } = await mount();
            el.session_id = 7;

            let sent = -1;
            const pending = el.run_op('do the thing', (msgId: number) => {
                sent = msgId;
            });

            el.handle_op_result({ type: 'SFTPOpResult', sid: 7, msg_id: sent, result: { result: 'Done' } });

            await expect(pending).resolves.toEqual({ result: 'Done' });
        });

        it('rejects with the remote message, and leaves the page banner alone', async () => {
            const { el } = await mount();
            el.session_id = 7;

            let sent = -1;
            const pending = el.run_op('delete', (msgId: number) => {
                sent = msgId;
            });

            el.handle_error({
                type: 'Error',
                kind: ProtocolMessageError.Generic,
                message: 'Could not delete: Permission denied',
                msg_id: sent,
            });

            await expect(pending).rejects.toThrow('Permission denied');
            expect(el.show_error).toBe(false);
        });

        it('ignores a result for an operation it is not waiting on', async () => {
            const { el } = await mount();
            el.session_id = 7;

            expect(() =>
                el.handle_op_result({ type: 'SFTPOpResult', sid: 7, msg_id: 4242, result: { result: 'Done' } }),
            ).not.toThrow();
        });

        it('blames an old agent when nothing answers', async () => {
            const { el } = await mount();
            el.session_id = 7;

            // After mount: rendering awaits timers of its own, and faking them
            // beforehand never lets the component finish connecting.
            vi.useFakeTimers();

            const pending = el.run_op('rename', () => undefined, 1_000);
            const assertion = expect(pending).rejects.toThrow(/too old/);

            vi.advanceTimersByTime(1_001);
            await assertion;
        });

        /// The editor used to save to `selected_item`, which the listing refresh
        /// after the first save clears — so the second save went nowhere.
        it('keeps saving to the file it opened after the listing refreshes', async () => {
            const { el } = await mount();
            el.session_id = 7;

            const opened = el.on_edit_action(entry('conf.yaml', 'File', {}, '/etc'), new Event('click'));

            const read = el.channel.send_sftp_read_file.mock.calls[0];
            expect(read[2]).toBe('/etc/conf.yaml');

            el.handle_op_result({
                type: 'SFTPOpResult',
                sid: 7,
                msg_id: read[3],
                result: {
                    result: 'FileContents',
                    path: '/etc/conf.yaml',
                    contents: Array.from(new TextEncoder().encode('a: 1\n')),
                },
            });
            await opened;
            expect(el.editor_text).toBe('a: 1\n');

            // What a refresh does to the selection, without a real listing.
            el.selected_item = null;
            el.editor_text = 'a: 2\n';

            const saving = el.save_editor();
            const write = el.channel.send_sftp_write_file.mock.calls[0];
            expect(write[2]).toBe('/etc/conf.yaml');

            el.handle_op_result({ type: 'SFTPOpResult', sid: 7, msg_id: write[4], result: { result: 'Done' } });
            await saving;

            expect(el.editor_saved_text).toBe('a: 2\n');
        });

        it('leaves the editor read-only when the file will not decode', async () => {
            const { el } = await mount();
            el.session_id = 7;

            const opened = el.on_edit_action(entry('app.bin', 'File', {}, '/opt'), new Event('click'));
            const read = el.channel.send_sftp_read_file.mock.calls[0];

            el.handle_op_result({
                type: 'SFTPOpResult',
                sid: 7,
                msg_id: read[3],
                result: { result: 'FileContents', path: '/opt/app.bin', contents: [0x7f, 0x45, 0x00, 0x4c] },
            });
            await opened;

            expect(el.editor_loaded).toBe(false);
            expect(el.editor_error).toMatch(/binary/i);
        });

        it('refuses to send without a session', async () => {
            const { el } = await mount();
            el.session_id = undefined;

            await expect(el.run_op('rename', () => undefined)).rejects.toThrow(/No active SFTP session/);
        });
    });

    describe('downloads', () => {
        const MiB = 1024 * 1024;
        const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
        const bytes = (n: number, fill = 1) => new Array<number>(n).fill(fill);

        function fakeWritable() {
            const writes: { position: number; length: number }[] = [];
            let release: (() => void) | undefined;
            const writable = {
                hold: false,
                write: vi.fn((op: { position: number; data: Uint8Array }) => {
                    writes.push({ position: op.position, length: op.data.length });
                    if (!writable.hold) return Promise.resolve();
                    return new Promise<void>((resolve) => {
                        release = resolve;
                    });
                }),
                close: vi.fn(() => Promise.resolve()),
                abort: vi.fn(() => Promise.resolve()),
            };
            return { writable, writes, release: () => release?.() };
        }

        async function begin(el: any, size: number, totalChunks: number) {
            el.session_id = 7;
            el.channel.send_sftp_download_start = vi.fn();
            el.channel.send_sftp_download_ack = vi.fn();

            const started = el.start_download(entry('big.iso', 'File', { size }));
            await flush();

            const call = el.channel.send_sftp_download_start.mock.calls[0];
            if (call) {
                el.handle_download_start_response({
                    type: 'SFTPDownloadStartResponse',
                    sid: 7,
                    msg_id: call[4],
                    response: { download_id: 3, total_size: size, total_chunks: totalChunks },
                });
            }
            await started;
            return call ? call[4] : undefined;
        }

        function chunk(el: any, msgId: number, index: number, data: number[]) {
            el.handle_download_chunk({
                type: 'SFTPDownloadChunk',
                sid: 7,
                msg_id: msgId,
                chunk: { download_id: 3, chunk_index: index, chunk_size: data.length, data },
            });
        }

        it('counts progress from a running total and ignores a repeated chunk', async () => {
            const { el } = await mount();
            el.pick_save_target = undefined;
            const size = 2 * 65536 + 10;
            const msgId = await begin(el, size, 3);

            chunk(el, msgId, 0, bytes(65536));
            chunk(el, msgId, 0, bytes(65536));

            const download = el.activeDownloads.get(msgId);
            expect(download.received_bytes).toBe(65536);
            expect(el.download_progress).toBeCloseTo((65536 / size) * 100);
            expect(el.channel.send_sftp_download_ack).toHaveBeenCalledTimes(1);
        });

        it('streams a large file to the picked file, acking each chunk only once it is written', async () => {
            const { el } = await mount();
            const target = fakeWritable();
            el.pick_save_target = vi.fn(() => Promise.resolve(target.writable));

            const size = 100 * MiB;
            const msgId = await begin(el, size, 2);
            expect(el.pick_save_target).toHaveBeenCalledWith('big.iso');
            expect(el.activeDownloads.get(msgId).sink.kind).toBe('disk');

            target.writable.hold = true;
            chunk(el, msgId, 0, bytes(65536));
            await flush();
            expect(target.writes).toEqual([{ position: 0, length: 65536 }]);
            expect(el.channel.send_sftp_download_ack).not.toHaveBeenCalled();

            target.release();
            await flush();
            expect(el.channel.send_sftp_download_ack).toHaveBeenCalledWith('node-1', 7, 3, 0);

            target.writable.hold = false;
            chunk(el, msgId, 1, bytes(10));
            await flush();
            expect(target.writes[1]).toEqual({ position: 65536, length: 10 });
            expect(target.writable.close).toHaveBeenCalledTimes(1);
            expect(el.download_finished).toBe(true);
            expect(el.activeDownloads.has(msgId)).toBe(false);
        });

        it('keeps small files in memory even where the picker exists', async () => {
            const { el } = await mount();
            el.pick_save_target = vi.fn();
            const msgId = await begin(el, 1 * MiB, 16);

            expect(el.pick_save_target).not.toHaveBeenCalled();
            expect(el.activeDownloads.get(msgId).sink.kind).toBe('memory');
        });

        it('streams a large file through the browser storage where there is no picker', async () => {
            const { el } = await mount();
            const target = fakeWritable();
            el.pick_save_target = undefined;
            el.store_in_browser = vi.fn(() => Promise.resolve(target.writable));

            const msgId = await begin(el, 5000 * MiB, 2);
            expect(el.store_in_browser).toHaveBeenCalledWith('big.iso', 5000 * MiB);
            chunk(el, msgId, 0, bytes(65536));
            chunk(el, msgId, 1, bytes(10));
            await flush();

            expect(target.writes).toEqual([{ position: 0, length: 65536 }, { position: 65536, length: 10 }]);
            expect(target.writable.close).toHaveBeenCalledTimes(1);
            expect(el.download_finished).toBe(true);
        });

        it('uses the browser storage when the picker is refused', async () => {
            const { el } = await mount();
            el.pick_save_target = vi.fn(() => Promise.reject(new Error('cross-origin frame')));
            el.store_in_browser = vi.fn(() => Promise.resolve(fakeWritable().writable));
            const msgId = await begin(el, 600 * MiB, 9600);

            expect(el.activeDownloads.get(msgId).sink.kind).toBe('disk');
        });

        it('has no maximum size where memory is all there is', async () => {
            const { el } = await mount();
            el.pick_save_target = undefined;
            el.store_in_browser = vi.fn(() => Promise.reject(new Error('private window')));
            const msgId = await begin(el, 5000 * MiB, 80000);

            expect(el.activeDownloads.get(msgId).sink.kind).toBe('memory');
            expect(el.show_error).toBe(false);
        });

        it('says so when the disk has no room, unless the file fits in memory', async () => {
            const { el } = await mount();
            el.pick_save_target = undefined;
            el.store_in_browser = vi.fn(() => Promise.reject(new NotEnoughRoom(300 * MiB)));
            const small = await begin(el, 400 * MiB, 6400);
            expect(el.activeDownloads.get(small).sink.kind).toBe('memory');
            el.cancel_download();

            const big = await begin(el, 5000 * MiB, 80000);
            expect(big).toBeUndefined();
            expect(el.show_error).toBe(true);
            expect(el.error_message).toMatch(/room for 314\.6 MB/);
        });

        it('does nothing when the user closes the save picker', async () => {
            const { el } = await mount();
            const abort = Object.assign(new Error('closed'), { name: 'AbortError' });
            el.pick_save_target = vi.fn(() => Promise.reject(abort));
            await begin(el, 100 * MiB, 1600);

            expect(el.channel.send_sftp_download_start).not.toHaveBeenCalled();
            expect(el.show_error).toBe(false);
        });

        it('throws away the partial file when the download is cancelled', async () => {
            const { el } = await mount();
            const target = fakeWritable();
            el.pick_save_target = vi.fn(() => Promise.resolve(target.writable));
            const msgId = await begin(el, 100 * MiB, 1600);

            chunk(el, msgId, 0, bytes(65536));
            el.cancel_download();
            await flush();

            expect(target.writable.abort).toHaveBeenCalledTimes(1);
            expect(target.writable.close).not.toHaveBeenCalled();
            expect(el.activeDownloads.size).toBe(0);
        });

        it('fails rather than leaving a hole when a middle chunk is the wrong size', async () => {
            const { el } = await mount();
            const target = fakeWritable();
            el.pick_save_target = vi.fn(() => Promise.resolve(target.writable));
            const msgId = await begin(el, 100 * MiB, 1600);

            chunk(el, msgId, 0, bytes(1000));
            await flush();

            expect(target.writes).toEqual([]);
            expect(target.writable.abort).toHaveBeenCalledTimes(1);
            expect(el.show_error).toBe(true);
            expect(el.error_message).toMatch(/chunk 0/);
        });
    });
    describe('uploads (PHSS-PERF-001)', () => {
        const flush = async () => {
            for (let i = 0; i < 5; i += 1) await new Promise((r) => setTimeout(r, 0));
        };

        async function begin(el: any, size: number) {
            el.session_id = 7;
            el.current_dir = '/srv';
            el.channel.send_sftp_upload_start = vi.fn();
            el.channel.send_sftp_upload_chunk = vi.fn();
            el.refresh_directory = vi.fn();

            const done = el.upload_file(new File([new Uint8Array(size)], 'big.bin'));
            await flush();
            const msgId = el.channel.send_sftp_upload_start.mock.calls[0][6];
            el.handle_upload_start_response({
                type: 'SFTPUploadStartResponse',
                sid: 7,
                msg_id: msgId,
                response: { upload_id: 4 },
            });
            await flush();
            return { done, msgId };
        }

        const sentIndexes = (el: any) =>
            el.channel.send_sftp_upload_chunk.mock.calls.map((c: any[]) => c[3]);

        function ack(el: any, index: number) {
            el.handle_upload_chunk_ack({ type: 'SFTPUploadChunkAck', sid: 7, upload_id: 4, chunk_index: index });
        }

        it('keeps eight chunks in flight instead of waiting for each ack', async () => {
            const { el } = await mount();
            const { done } = await begin(el, 20 * 65536);

            expect(sentIndexes(el)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
            expect(el.pendingUploadAcks.size).toBe(8);

            for (let i = 0; i < 20; i += 1) {
                ack(el, i);
                await flush();
                expect(el.pendingUploadAcks.size).toBeLessThanOrEqual(8);
            }
            await done;

            expect(sentIndexes(el)).toEqual([...Array(20).keys()]);
            expect(el.upload_finished).toBe(true);
            expect(el.upload_progress).toBe(100);
            expect(el.refresh_directory).toHaveBeenCalled();
        });

        it('tags every chunk with the upload msg_id', async () => {
            const { el } = await mount();
            const { done, msgId } = await begin(el, 3 * 65536);
            for (const call of el.channel.send_sftp_upload_chunk.mock.calls) {
                expect(call[6]).toBe(msgId);
            }
            [0, 1, 2].forEach((i) => ack(el, i));
            await done;
        });

        it('fails at once on an agent error and sends nothing more', async () => {
            const { el } = await mount();
            const { done, msgId } = await begin(el, 20 * 65536);

            ack(el, 0);
            await flush();
            const sentBefore = sentIndexes(el).length;

            el.handle_error({
                type: 'Error',
                kind: ProtocolMessageError.Generic,
                message: 'Upload failed: chunk 2 arrived out of order; expected chunk 1',
                msg_id: msgId,
            });
            await done;

            expect(sentIndexes(el)).toHaveLength(sentBefore);
            expect(el.pendingUploadAcks.size).toBe(0);
            expect(el.upload_finished).toBe(false);
            expect(el.show_error).toBe(true);
            expect(el.error_message).toMatch(/out of order/);
        });

        it('stops sending when the user cancels', async () => {
            const { el } = await mount();
            const { done } = await begin(el, 20 * 65536);
            el.cancel_active_upload();
            for (let i = 0; i < 8; i += 1) ack(el, i);
            await done;

            expect(sentIndexes(el)).toHaveLength(8);
            expect(el.show_error).toBe(false);
        });
    });

    // A phone's camera puts the browser in the background, and the system drops
    // its socket. The page removes the widget once it reports a disconnect.
    describe('uploads whose connection drops while the file is chosen', () => {
        const tick = () => new Promise((r) => setTimeout(r, 5));
        const photo = () => new File([new Uint8Array(10)], 'photo.jpg');
        const closed = (channel: any) => channel.on_connection_close.mock.calls[0][0]();
        const failed = (channel: any) => channel.on_connection_error.mock.calls[0][0](new Error('gone'));
        const chosen = (el: any, files: File[]) => el.on_upload_selected({ target: { files, value: 'x' } });

        async function opened() {
            const { el } = await mount();
            const states: string[] = [];
            el.addEventListener('connectionStateChanged', (e: any) => states.push(e.detail[0]));
            el.session_id = 7;
            el.current_dir = '/photos';
            el.uploadInputEl = { click: vi.fn() };
            const first = el.channel;
            first.send_sftp_upload_start = vi.fn();
            return { el, states, first };
        }

        /** The new connection's session opens, with its own upload spy. */
        function reopen(el: any) {
            el.channel.send_sftp_upload_start = vi.fn();
            el.handle_tunnel_opened({ type: 'TunnelOpened', sid: 9 });
            return el.channel.send_sftp_upload_start;
        }

        it('says nothing, connects again and uploads to the same folder', async () => {
            const { el, states, first } = await opened();
            el.open_upload_picker();
            failed(first);
            closed(first);
            expect(states).toEqual([]);

            chosen(el, [photo()]);
            await tick();
            expect(el.channel).not.toBe(first);
            expect(el.channel.connect).toHaveBeenCalled();

            const start = reopen(el);
            expect(start.mock.calls[0].slice(1, 4)).toEqual([9, 'photo.jpg', '/photos']);
            expect(states).toEqual([]);
            expect(el.show_error).toBe(false);
        });

        it('starts over when the drop is only noticed after the file is back', async () => {
            const { el, states, first } = await opened();
            el.open_upload_picker();
            chosen(el, [photo()]);
            expect(first.send_sftp_upload_start).toHaveBeenCalledTimes(1);

            failed(first);
            closed(first);
            await tick();
            const start = reopen(el);
            expect(start).toHaveBeenCalledTimes(1);
            expect(states).toEqual([]);
            expect(el.show_error).toBe(false);
        });

        it('tries once: a second drop is a disconnect', async () => {
            const { el, states, first } = await opened();
            el.open_upload_picker();
            closed(first);
            chosen(el, [photo()]);
            await tick();
            closed(el.channel);
            expect(states).toEqual(['disconnected']);
            expect(el.heldUpload).toBeUndefined();
        });

        it('connects again, with nothing to upload, when the chooser is dismissed', async () => {
            const { el, first } = await opened();
            el.open_upload_picker();
            closed(first);
            el.shadowRoot.querySelector('input[type="file"]').dispatchEvent(new Event('cancel'));
            await tick();
            expect(el.channel).not.toBe(first);
            expect(reopen(el)).not.toHaveBeenCalled();
        });

        it('drops the waiting photo when the user cancels while it reconnects', async () => {
            const { el, first } = await opened();
            el.open_upload_picker();
            chosen(el, [photo()]);
            closed(first);
            await tick();
            el.cancel_upload();
            expect(reopen(el)).not.toHaveBeenCalled();
        });

        it('still reports a drop with no chooser open', async () => {
            const { el, states, first } = await opened();
            closed(first);
            expect(states).toEqual(['disconnected']);
            expect(el.channel).toBe(first);
        });

        it('leaves a kept connection alone', async () => {
            const { el, first } = await opened();
            el.open_upload_picker();
            chosen(el, [photo()]);
            await tick();
            expect(el.channel).toBe(first);
            expect(first.send_sftp_upload_start).toHaveBeenCalledTimes(1);
        });
    });

    describe('console (PHSS-SEC-005)', () => {
        afterEach(() => {
            vi.restoreAllMocks();
        });

        function consoleText(spies: ReturnType<typeof vi.spyOn>[]): string {
            return spies
                .flatMap((spy) => spy.mock.calls)
                .map((call) => call.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '))
                .join('\n');
        }

        it('never prints a listing, tunnel data or an unknown frame', async () => {
            const spies = (['log', 'info', 'debug', 'warn'] as const).map((level) =>
                vi.spyOn(console, level).mockImplementation(() => {}),
            );
            const { el } = await mount();
            const dispatch = el.channel.on_protocol_message.mock.calls[0][0];

            dispatch({
                data: {
                    web: {
                        type: 'SFTPListItems',
                        sid: 1,
                        path: '/srv/secret-project',
                        dir: { ...entry('secret-project', 'Folder'), items: [entry('payroll-2026.xlsx', 'File', { size: 4242 }, '/srv/secret-project')] },
                    },
                },
            });
            dispatch({ data: { web: { type: 'TunnelData', sid: 1, data: [104, 117, 110, 116, 101, 114, 50] } } });
            dispatch({ data: { web: { type: 'SomethingNew', path: '/srv/secret-project/payroll-2026.xlsx' } } });

            const printed = consoleText(spies);
            expect(printed).not.toContain('payroll-2026.xlsx');
            expect(printed).not.toContain('secret-project');
            expect(printed).not.toContain('104');
            // The unknown frame is still reported, by type.
            expect(printed).toContain('SomethingNew');
            // And the listing was still handled.
            expect(el.current_dir).toBe('/srv/secret-project');
        });
    });


    describe('cancelling a transfer (PHSS-REL-006)', () => {
        it('tells the agent to stop an upload', async () => {
            const { el } = await mount();
            el.channel.is_connected.mockReturnValue(true);
            el.session_id = 5;
            el.activeUploadId = 77;

            el.cancel_upload();

            expect(el.channel.send_sftp_cancel_upload).toHaveBeenCalledWith('node-1', 5, 77, undefined);
            expect(el.activeUploadId).toBeUndefined();
        });

        it('tells the agent to stop a download, once the agent has named it', async () => {
            const { el } = await mount();
            el.channel.is_connected.mockReturnValue(true);
            el.session_id = 5;
            const download = { download_id: 31, sink: { kind: 'memory', chunks: [] } } as any;
            el.activeDownloads.set(9, download);
            el.activeDownloadMsgId = 9;

            el.cancel_download();

            expect(el.channel.send_sftp_cancel_download).toHaveBeenCalledWith('node-1', 5, 31, undefined);
            expect(el.activeDownloads.size).toBe(0);
        });

        it('sends nothing for a download the agent has not named yet', async () => {
            const { el } = await mount();
            el.channel.is_connected.mockReturnValue(true);
            el.session_id = 5;
            el.activeDownloads.set(9, { download_id: 0, sink: { kind: 'memory', chunks: [] } } as any);
            el.activeDownloadMsgId = 9;

            el.cancel_download();

            expect(el.channel.send_sftp_cancel_download).not.toHaveBeenCalled();
        });
    });

});
