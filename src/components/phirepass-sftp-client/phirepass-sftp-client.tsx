import { Component, Host, Method, Prop, State, Watch, h } from '@stencil/core';
import { Event, EventEmitter } from '@stencil/core';
import init, { Channel as PhirepassChannel } from 'phirepass-channel';
import type { ChannelFactory, ChannelLike } from '../../common/channel';

import svg from './phirepass-sftp-client.logo.svg';
import max from './phirepass-sftp-client.max.svg';
import chevron from './phirepass-sftp-client.chevron.svg';
import folder from './phirepass-sftp-client.folder.svg';
import file from './phirepass-sftp-client.file.svg';
import go_up from './phirepass-sftp-client.go_up.svg';
import refresh from './phirepass-sftp-client.refresh.svg';
import upload from './phirepass-sftp-client.upload.svg';
import { UPLOAD_CHUNK_BYTES, UPLOAD_WINDOW, send_windowed } from './upload';

import {
    ConnectionState,
    ProtocolMessage,
    ProtocolMessageError,
    ProtocolMessageType,
    ProtocolMessageWebAuthSuccess,
    ProtocolMessageWebError,
    ProtocolMessageWebSFTPDownloadChunk,
    ProtocolMessageWebSFTPDownloadStartResponse,
    ProtocolMessageWebSFTPListItems,
    ProtocolMessageWebSFTPOpResult,
    ProtocolMessageWebSFTPUploadChunkAck,
    ProtocolMessageWebSFTPUploadStartResponse,
    ProtocolMessageWebTunnelClosed,
    ProtocolMessageWebTunnelData,
    ProtocolMessageWebTunnelOpened,
    SFTPListItem,
    SessionLatency,
    session_latency,
    waking_message,
    WOKE_MESSAGE,
} from '../../common/protocol';
import {
    DOWNLOAD_CHUNK_BYTES,
    DOWNLOAD_MEMORY_SAFE_BYTES,
    DOWNLOAD_STREAM_MIN_BYTES,
    DownloadWritable,
} from './download';
import { NotEnoughRoom, remove_leftovers, store_in_browser } from './browser-storage';

type PendingUploadStart = {
    timeout: number;
    resolve: (uploadId: number) => void;
    reject: (err: Error) => void;
};

type PendingUploadAck = {
    timeout: number;
    resolve: () => void;
    reject: (err: Error) => void;
};

type PendingDownloadStart = {
    timeout: number;
    resolve: (payload: { download_id: number; total_size: number; total_chunks: number }) => void;
    reject: (err: Error) => void;
};

/**
 * Where a download's bytes go. `memory` assembles a Blob at the end, as every
 * download used to; `disk` writes each chunk to its place in the picked file,
 * or in one in the browser's storage, as it arrives, so memory stays flat
 * whatever the file's size.
 */
type DownloadSink =
    | { kind: 'memory'; chunks: Map<number, Uint8Array> }
    | { kind: 'disk'; writable: DownloadWritable; queue: Promise<void>; failed: boolean };

type ActiveDownload = {
    filename: string;
    sink: DownloadSink;
    /** Indices already counted, so a repeated chunk is not counted twice. */
    received: Set<number>;
    /** Running total, so progress is O(1) per chunk rather than a re-sum. */
    received_bytes: number;
    total_chunks: number;
    total_size: number;
    download_id: number;
    startTime: number;
};

/** The answer to one filesystem operation, as it arrives over the wire. */
type SFTPOpAnswer = ProtocolMessageWebSFTPOpResult['result'];

type PendingOp = {
    /** Infinitive used in the failure message: "Could not <verb>". */
    verb: string;
    timeout: number;
    resolve: (result: SFTPOpAnswer) => void;
    reject: (err: Error) => void;
};

/** Which single-text-field dialog is open, if any. */
type PromptKind = 'mkdir' | 'rename';

type SortKey = 'name' | 'size' | 'modified';

/**
 * Rows drawn at first, and added by each "Show more". A row is about thirty
 * elements, so a folder of 50,000 entries drawn whole hangs the page.
 */
const ROWS_STEP = 500;

/** One collator for every comparison: `localeCompare` with options builds its own each time. */
const by_name = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

// https://sweet-sftp-view.lovable.app/

@Component({
    tag: 'phirepass-sftp-client',
    styleUrl: 'phirepass-sftp-client.css',
    shadow: true,
})
export class PhirepassSftpClient {
    private channel!: ChannelLike;
    private domReady = false;
    private runtimeReady = false;
    private connected = false;
    private uploadInputEl?: HTMLInputElement;
    private msgId = 1;
    private activeUploadToken = 0;
    private pendingUploadStarts = new Map<number, PendingUploadStart>();
    private pendingUploadAcks = new Map<string, PendingUploadAck>();
    /** msg_id every frame of the running upload carries, so an agent error
     * about any of its chunks can be routed back to it. */
    private activeUploadMsgId?: number;
    private activeUploadId?: number;
    /**
     * The browser's file chooser is open. On a phone it may hand over to the
     * camera, which puts the browser in the background for long enough that
     * the system drops its socket. The page removes this widget when it reports
     * a disconnect, and the photo would come back to nothing, so a drop is
     * kept quiet until the chooser returns.
     */
    private picking = false;
    private lost_while_picking = false;
    /** An upload asked for but not yet answered by the agent. */
    private startingUpload?: File;
    /** A picked file waiting for a new connection to open. */
    private heldUpload?: File;
    private pendingDownloadStarts = new Map<number, PendingDownloadStart>();
    private activeDownloads = new Map<number, ActiveDownload>();
    private activeDownloadMsgId?: number;
    private pendingOps = new Map<number, PendingOp>();
    private promptInputEl?: HTMLInputElement;
    private editorPath = '';
    private editorTextEl?: HTMLTextAreaElement;
    // private inputMode: InputMode = InputMode.Default;

    private session_id?: number;
    // private usernameBuffer = "";
    // private passwordBuffer = "";

    @Prop()
    name = 'SFTP';

    @Prop()
    description = 'Client';

    @Prop()
    hideHeader = false;

    @Prop()
    serverHost = "phirepass.com";

    @Prop()
    serverPort = 443;

    @Prop()
    allowInsecure = false;

    @Prop()
    heartbeatInterval = 30_000;

    @Prop()
    nodeId!: string;

    @Prop()
    serviceId!: string;

    @Prop()
    token!: string;

    @Watch('nodeId')
    onNodeIdChange(newValue?: string, _oldValue?: string) {
        // Handle the change in node_id here
        // console.log(`node_id changed from ${oldValue} to ${newValue}`);

        // Always clear local session state and reset terminal view
        this.reset_session_state();
        // this.terminal.reset();

        // Close existing comms if connected
        if (this.channel && this.channel.is_connected()) {
            this.close_comms();
        }

        // Open new comms for the updated node
        if (newValue) {
            this.open_comms();
            this.channel.connect();
            this.status = 'Connecting...';
        }
    }

    @Prop()
    serverId?: string;

    /**
     * Supplies the channel instead of a WebSocket to the server — for demos,
     * screenshots and tests. A property only (a function cannot be an
     * attribute); read once, when the widget connects. See `ChannelFactory`.
     */
    @Prop()
    channelFactory?: ChannelFactory;

    @Watch('serverId')
    onServerIdChange(_newValue?: string, _oldValue?: string) {
        this.onNodeIdChange(this.nodeId, this.nodeId);
    }

    @Event({
        eventName: 'maximize',
        composed: true,
        cancelable: true,
        bubbles: true,
    })
    maximizeEvent: EventEmitter<boolean> | undefined;

    @Method()
    async maximize() {
        this.max = !this.max;
    }

    @Method()
    async minimize() {
        this.max = false;
    }

    @Event({
        eventName: 'connectionStateChanged',
        composed: true,
        cancelable: true,
        bubbles: true,
    })
    connectionStateChanged!: EventEmitter<[ConnectionState, unknown?]>;

    /** The open session's round trip, when it opens and every few seconds after. */
    @Event({
        eventName: 'latencyChanged',
        composed: true,
        cancelable: false,
        bubbles: false,
    })
    latencyChanged!: EventEmitter<SessionLatency>;

    @State()
    max = false;

    @State()
    show_login_screen = false;

    @State()
    show_login_screen_username = false;

    @State()
    show_error = false;

    @State()
    error_message = '';

    @State()
    show_login_screen_password = false;

    @State()
    show_navigation = false;

    @State()
    breadcrumbs: Array<{ label: string, path: string }> = [];

    @State()
    current_dir = '.';

    @State()
    listing: Array<SFTPListItem> = [];

    /** The folder holds more than `listing`: the agent stops at a maximum. */
    @State()
    listing_truncated = false;

    /** How many of the rows are drawn; see ROWS_STEP. */
    @State()
    rows_shown = ROWS_STEP;

    /** `listing` in order, kept until it or the order changes: a render must not sort it again. */
    private sorted?: { listing: Array<SFTPListItem>; key: SortKey; asc: boolean; rows: Array<SFTPListItem> };

    @State()
    show_content = false;

    @State()
    show_loader = false;

    @State()
    version = '';

    @State()
    status = 'Disconnected';

    @State()
    selected_item: SFTPListItem | null = null;

    @State()
    show_upload_modal = false;

    @State()
    upload_progress = 0;

    @State()
    upload_file_name = '';

    @State()
    upload_speed = '--';

    @State()
    upload_finished = false;

    @State()
    show_download_modal = false;

    @State()
    download_progress = 0;

    @State()
    download_file_name = '';

    @State()
    download_speed = '--';

    @State()
    download_finished = false;

    @State()
    show_delete_modal = false;

    @State()
    delete_file_name = '';

    @State()
    delete_loading = false;

    @State()
    delete_is_dir = false;

    @State()
    delete_recursive = false;

    @State()
    delete_error = '';

    /** `mkdir` and `rename` share one dialog: both take a single name. */
    @State()
    prompt_kind: PromptKind | null = null;

    @State()
    prompt_value = '';

    @State()
    prompt_error = '';

    @State()
    prompt_busy = false;

    @State()
    chmod_target: SFTPListItem | null = null;

    /** Permission bits under edit, masked to 0o7777. */
    @State()
    chmod_mode = 0;

    @State()
    chmod_error = '';

    @State()
    chmod_busy = false;

    @State()
    show_editor = false;

    @State()
    editor_name = '';

    @State()
    editor_text = '';

    /** What is on the remote, so the dialog knows whether it has edits. */
    @State()
    editor_saved_text = '';

    @State()
    editor_busy: '' | 'loading' | 'saving' = '';

    @State()
    editor_error = '';

    @State()
    editor_confirm_discard = false;

    /** False until the file's contents are in hand, so a failed open is read-only. */
    @State()
    editor_loaded = false;

    @State()
    filter = '';

    @State()
    sort_key: SortKey = 'name';

    @State()
    sort_asc = true;

    private toggle_max() {
        this.maximizeEvent?.emit(!this.max);
    }

    async connectedCallback() {
        if (!this.channelFactory) {
            await init();
        }
        // this.setup_terminal();
        this.open_comms();
        this.runtimeReady = true;
        void remove_leftovers();

        if (!this.nodeId) {
            console.warn('Prop node_id is not set. Cannot connect to terminal.');
            return;
        }

        this.try_connect();
    }

    componentDidLoad() {
        this.domReady = true;
        this.try_connect();
    }

    async disconnectedCallback() {
        // if (this.resizeDebounceHandle) {
        //     clearTimeout(this.resizeDebounceHandle);
        //     this.resizeDebounceHandle = undefined;
        // }
        //
        // if (this.resizeObserver) {
        //     this.resizeObserver.disconnect();
        // }

        this.connected = false;
        this.domReady = false;
        this.runtimeReady = false;
        this.forget_picked_upload();
        this.cancel_active_upload();
        this.cancel_active_download();
        this.clear_pending_operations();
        this.close_comms();
        // this.destroy_terminal();
    }

    private next_msg_id(): number {
        const id = this.msgId;
        this.msgId += 1;
        return id;
    }

    private clear_pending_operations() {
        this.pendingUploadStarts.forEach((pending) => {
            window.clearTimeout(pending.timeout);
            pending.reject(new Error('Upload start aborted'));
        });
        this.pendingUploadStarts.clear();

        this.pendingUploadAcks.forEach((pending) => {
            window.clearTimeout(pending.timeout);
            pending.reject(new Error('Upload chunk aborted'));
        });
        this.pendingUploadAcks.clear();

        this.pendingDownloadStarts.forEach((pending) => {
            window.clearTimeout(pending.timeout);
            pending.reject(new Error('Download start aborted'));
        });
        this.pendingDownloadStarts.clear();

        this.pendingOps.forEach((pending) => {
            window.clearTimeout(pending.timeout);
            pending.reject(new Error(`Could not ${pending.verb}: the session ended.`));
        });
        this.pendingOps.clear();

        Array.from(this.activeDownloads.keys()).forEach((msgId) => this.discard_download(msgId));
    }

    /**
     * Forget a download and, for one streaming to disk, throw away the partial
     * file: `abort()` discards what was written, where `close()` would leave a
     * truncated file looking like a finished one.
     */
    private discard_download(msgId: number) {
        const download = this.activeDownloads.get(msgId);
        this.activeDownloads.delete(msgId);
        if (this.activeDownloadMsgId === msgId) {
            this.activeDownloadMsgId = undefined;
        }

        if (download?.sink.kind === 'disk') {
            const sink = download.sink;
            sink.failed = true;
            sink.queue = sink.queue
                .catch(() => undefined)
                .then(() => sink.writable.abort())
                .catch(() => undefined);
        }
    }

    /**
     * Ask where to save a large file. Kept as a member so tests can stand in
     * for the browser's picker; `undefined` when this browser has none.
     */
    private pick_save_target: ((suggestedName: string) => Promise<DownloadWritable>) | undefined =
        typeof window !== 'undefined' && typeof (window as any).showSaveFilePicker === 'function'
            ? async (suggestedName: string) => {
                  const handle = await (window as any).showSaveFilePicker({ suggestedName });
                  return (await handle.createWritable()) as DownloadWritable;
              }
            : undefined;

    /** Where a large file goes without a picker. A member for the same reason. */
    private store_in_browser = store_in_browser;

    /**
     * Tell the agent to stop a transfer (PHSS-REL-006). Without this the
     * agent kept the remote file open, and a cancelled upload's partial file
     * on disk, until its idle sweep. Fire and forget: the agent answers `Done`
     * with no `msg_id`, which nothing waits on.
     */
    private send_transfer_cancel(kind: 'upload' | 'download', transferId: number) {
        if (!this.channel || this.session_id === undefined || !this.channel.is_connected()) {
            return;
        }
        try {
            if (kind === 'upload') {
                this.channel.send_sftp_cancel_upload(this.nodeId, this.session_id, transferId, undefined);
            } else {
                this.channel.send_sftp_cancel_download(this.nodeId, this.session_id, transferId, undefined);
            }
        } catch {
            // The socket is going away; the agent's session teardown covers it.
        }
    }

    private cancel_active_upload() {
        if (this.activeUploadId !== undefined) {
            this.send_transfer_cancel('upload', this.activeUploadId);
            this.activeUploadId = undefined;
        }
        this.activeUploadToken += 1;
        this.upload_progress = 0;
        this.upload_finished = false;
        this.upload_speed = '--';
    }

    private cancel_active_download() {
        if (this.activeDownloadMsgId !== undefined) {
            const downloadId = this.activeDownloads.get(this.activeDownloadMsgId)?.download_id;
            // 0 until the agent's start response names the download.
            if (downloadId) {
                this.send_transfer_cancel('download', downloadId);
            }
            this.discard_download(this.activeDownloadMsgId);
        }
        this.activeDownloadMsgId = undefined;
        this.download_progress = 0;
        this.download_finished = false;
        this.download_speed = '--';
    }

    private format_duration(seconds: number): string {
        if (!Number.isFinite(seconds) || seconds < 0) {
            return '--';
        }

        if (seconds < 60) {
            return `${seconds.toFixed(0)}s`;
        }

        const minutes = Math.floor(seconds / 60);
        const remainderSeconds = Math.floor(seconds % 60);
        if (minutes < 60) {
            return `${minutes}m ${remainderSeconds}s`;
        }

        const hours = Math.floor(minutes / 60);
        const remainderMinutes = minutes % 60;
        return `${hours}h ${remainderMinutes}m`;
    }

    private format_percent(value: number): string {
        const safe = Number.isFinite(value) ? value : 0;
        return `${safe.toFixed(2)}%`;
    }

    private format_transfer_rate(bytesPerSecond: number): string {
        if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) {
            return '--';
        }

        return `${this.format_size(bytesPerSecond)}/s`;
    }

    private update_upload_progress(uploadedBytes: number, totalBytes: number, startTime: number) {
        const progress = totalBytes > 0 ? (uploadedBytes / totalBytes) * 100 : 0;
        this.upload_progress = Math.max(0, Math.min(100, progress));

        if (uploadedBytes >= totalBytes) {
            this.upload_finished = true;
            this.upload_speed = '--';
            return;
        }

        const elapsedSeconds = (performance.now() - startTime) / 1000;
        const speed = elapsedSeconds > 0 ? uploadedBytes / elapsedSeconds : 0;
        this.upload_speed = this.format_transfer_rate(speed);
        const remaining = totalBytes - uploadedBytes;
        const eta = speed > 0 ? remaining / speed : NaN;
        this.status = `Uploading ${this.format_size(uploadedBytes)} / ${this.format_size(totalBytes)} (ETA ${this.format_duration(eta)})`;
    }

    private update_download_progress(receivedBytes: number, totalBytes: number, startTime: number) {
        const progress = totalBytes > 0 ? (receivedBytes / totalBytes) * 100 : 0;
        this.download_progress = Math.max(0, Math.min(100, progress));

        if (receivedBytes >= totalBytes) {
            this.download_finished = true;
            this.download_speed = '--';
            return;
        }

        const elapsedSeconds = (Date.now() - startTime) / 1000;
        const speed = elapsedSeconds > 0 ? receivedBytes / elapsedSeconds : 0;
        this.download_speed = this.format_transfer_rate(speed);
        const remaining = totalBytes - receivedBytes;
        const eta = speed > 0 ? remaining / speed : NaN;
        this.status = `Downloading ${this.format_size(receivedBytes)} / ${this.format_size(totalBytes)} (ETA ${this.format_duration(eta)})`;
    }

    private connect() {
        this.connected = true;
        this.channel.connect();
        this.status = 'Connecting...';
        // const container = this.containerEl;
        // console.log('Attempting to connect terminal to container:', container);
        // if (container) {
        //     this.terminal.open(container);
        //     console.log('Terminal opened in container');
        //     this.connected = true;
        //     this.fit_terminal_safely();
        //     this.terminal.focus();
        //     this.terminal.onData(this.handle_terminal_data.bind(this));
        //     this.channel.connect();
        //     this.setup_resize_observer();
        //     console.log('Terminal connected and ready');
        // }
    }

    private try_connect() {
        if (this.connected || !this.domReady || !this.runtimeReady) {
            return;
        }

        if (!this.channel) {
            return;
        }

        this.connect();
    }

    private create_web_socket_endpoint(): string {
        const protocol = this.allowInsecure ? 'ws' : 'wss';

        if (!this.allowInsecure && this.serverPort === 443) {
            return `${protocol}://${this.serverHost}`;
        }

        if (this.allowInsecure && this.serverPort === 80) {
            return `${protocol}://${this.serverHost}`;
        }

        return `${protocol}://${this.serverHost}:${this.serverPort}`;
    }

    private handle_error(error: ProtocolMessageWebError) {
        if (error.msg_id !== undefined) {
            const pendingUploadStart = this.pendingUploadStarts.get(error.msg_id);
            if (pendingUploadStart) {
                window.clearTimeout(pendingUploadStart.timeout);
                pendingUploadStart.reject(new Error(error.message || 'Upload start failed'));
                this.pendingUploadStarts.delete(error.msg_id);
            }

            if (error.msg_id === this.activeUploadMsgId && this.activeUploadId !== undefined) {
                // Any refused chunk ends the upload on the agent, so every ack
                // still awaited is never coming: fail them now rather than one
                // 30 s timeout at a time. The upload's own catch shows the
                // message, so the generic banner below is skipped.
                this.fail_upload_acks(this.activeUploadId, error.message || 'Upload failed');
                return;
            }

            const pendingDownloadStart = this.pendingDownloadStarts.get(error.msg_id);
            if (pendingDownloadStart) {
                window.clearTimeout(pendingDownloadStart.timeout);
                pendingDownloadStart.reject(new Error(error.message || 'Download start failed'));
                this.pendingDownloadStarts.delete(error.msg_id);
            }

            if (this.activeDownloads.has(error.msg_id)) {
                this.discard_download(error.msg_id);
                this.download_finished = false;
            }

            const pendingOp = this.pendingOps.get(error.msg_id);
            if (pendingOp) {
                window.clearTimeout(pendingOp.timeout);
                this.pendingOps.delete(error.msg_id);
                pendingOp.reject(new Error(error.message || `Could not ${pendingOp.verb}.`));

                // The caller puts this message in the dialog the user is
                // looking at. Raising the page-level banner as well would say
                // the same thing twice, in the place they are not looking.
                this.show_loader = false;
                return;
            }
        }

        switch (error.kind) {
            case ProtocolMessageError.Generic:
            case ProtocolMessageError.Authentication:
                this.error_message = error.message || 'An unknown error occurred.';
                this.show_error = true;
                // Before the session opened, an error is the node refusing it:
                // the owner denied it on the phone, or the service is gone. The
                // socket to the server is still up, but the panel around this
                // widget must not go on saying "connected".
                if (this.session_id === undefined) {
                    this.heldUpload = undefined;
                    this.status = 'Not connected';
                    this.connectionStateChanged.emit([ConnectionState.Error, new Error(this.error_message)]);
                }
                break;
            case ProtocolMessageError.RequiresUsername:
                this.show_login_screen_username = true;
                this.show_login_screen_password = false;
                this.show_login_screen = true;
                break;
            case ProtocolMessageError.RequiresPassword:
                this.show_login_screen_username = false;
                this.show_login_screen_password = true;
                this.show_login_screen = true;
                break;
            case ProtocolMessageError.RequiresUsernamePassword:
                this.show_login_screen_username = true;
                this.show_login_screen_password = true;
                this.show_login_screen = true;
                break;
        }

        setTimeout(() => {
            this.show_loader = false;
        }, 1_000);
    }

    private handle_auth_success(auth: ProtocolMessageWebAuthSuccess) {
        this.clear_creds_buffer();
        this.version = auth.version;
        this.channel.start_heartbeat(this.heartbeatInterval <= 15_000 ? 30_000 : this.heartbeatInterval);
        this.channel.open_sftp_tunnel(this.nodeId, this.serviceId);
        // Signed in to the server; the node has yet to open the session.
        this.status = 'Opening...';
    }

    private handle_tunnel_opened(web: ProtocolMessageWebTunnelOpened) {
        this.session_id = web.sid;
        this.status = 'Connected';
        // this.terminal.reset();
        // this.fit_terminal_safely();
        // this.send_ssh_terminal_resize();
        this.channel.send_sftp_list_data(this.nodeId, this.session_id!, this.current_dir);

        const held = this.heldUpload;
        this.heldUpload = undefined;
        if (held) {
            void this.upload_file(held, false);
        }
    }

    private handle_sftp_list_items(web: ProtocolMessageWebSFTPListItems) {
        setTimeout(() => {
            this.show_loader = false;
        }, 500);

        // A filter is about the directory you typed it in; carrying it into
        // the next one hides most of what you just navigated to.
        if (web.path !== this.current_dir) {
            this.filter = '';
            this.rows_shown = ROWS_STEP;
        }

        this.listing = web.dir.items;
        this.listing_truncated = web.truncated ?? false;
        this.current_dir = web.path;
        this.breadcrumbs = web.path.split('/').map((path, index, arr) => {
            if (path === '' && index === 0) {
                return { label: '/', path: '/' };
            }

            return { label: path, path: arr.slice(0, index + 1).join('/') };
        });

        this.show_content = true;
        this.show_navigation = true;
    }

    private handle_upload_start_response(web: ProtocolMessageWebSFTPUploadStartResponse) {
        if (web.msg_id === undefined) {
            return;
        }

        const pending = this.pendingUploadStarts.get(web.msg_id);
        if (!pending) {
            return;
        }

        window.clearTimeout(pending.timeout);
        pending.resolve(web.response.upload_id);
        this.pendingUploadStarts.delete(web.msg_id);
    }

    private fail_upload_acks(uploadId: number, message: string) {
        const prefix = `${uploadId}_`;
        for (const [key, pending] of this.pendingUploadAcks) {
            if (!key.startsWith(prefix)) {
                continue;
            }
            window.clearTimeout(pending.timeout);
            this.pendingUploadAcks.delete(key);
            pending.reject(new Error(message));
        }
    }

    private handle_upload_chunk_ack(web: ProtocolMessageWebSFTPUploadChunkAck) {
        const key = `${web.upload_id}_${web.chunk_index}`;
        const pending = this.pendingUploadAcks.get(key);
        if (!pending) {
            return;
        }

        window.clearTimeout(pending.timeout);
        pending.resolve();
        this.pendingUploadAcks.delete(key);
    }

    private handle_download_start_response(web: ProtocolMessageWebSFTPDownloadStartResponse) {
        if (web.msg_id === undefined) {
            return;
        }

        const pending = this.pendingDownloadStarts.get(web.msg_id);
        if (!pending) {
            return;
        }

        window.clearTimeout(pending.timeout);
        pending.resolve({
            download_id: web.response.download_id,
            total_size: web.response.total_size,
            total_chunks: web.response.total_chunks,
        });
        this.pendingDownloadStarts.delete(web.msg_id);
    }

    private finalize_download(msgId: number) {
        const download = this.activeDownloads.get(msgId);
        if (!download) {
            return;
        }

        if (download.sink.kind === 'disk') {
            this.finalize_disk_download(msgId, download);
            return;
        }

        const sortedChunks = Array.from(download.sink.chunks.entries())
            .sort((a, b) => a[0] - b[0])
            .map(([, data]) => data);

        // Not copied first: this may be a file of any size.
        const blob = new Blob(sortedChunks as BlobPart[], { type: 'application/octet-stream' });
        const objectUrl = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = objectUrl;
        anchor.download = download.filename;
        document.body.appendChild(anchor);
        anchor.click();
        document.body.removeChild(anchor);
        URL.revokeObjectURL(objectUrl);

        this.complete_download(msgId);
    }

    /**
     * Close the picked file once every queued write has landed. Closing is what
     * makes the browser move the file into place, so until it resolves the
     * download is not finished, whatever the progress bar says.
     */
    private finalize_disk_download(msgId: number, download: ActiveDownload) {
        const sink = download.sink;
        if (sink.kind !== 'disk') {
            return;
        }

        sink.queue = sink.queue
            .then(() => {
                if (sink.failed) {
                    return;
                }
                return sink.writable.close().then(() => {
                    if (this.activeDownloads.get(msgId) === download) {
                        this.complete_download(msgId);
                    }
                });
            })
            .catch((err) => this.fail_download(msgId, err));
    }

    private complete_download(msgId: number) {
        this.activeDownloads.delete(msgId);
        if (this.activeDownloadMsgId === msgId) {
            this.activeDownloadMsgId = undefined;
        }

        this.download_finished = true;
        this.status = 'Connected';
    }

    private fail_download(msgId: number, err: unknown) {
        if (!this.activeDownloads.has(msgId)) {
            return;
        }

        this.discard_download(msgId);
        this.show_error = true;
        this.error_message = `Download failed: ${err instanceof Error ? err.message : String(err)}`;
        this.cancel_download();
    }

    private handle_download_chunk(web: ProtocolMessageWebSFTPDownloadChunk) {
        if (web.msg_id === undefined) {
            return;
        }

        const msgId = web.msg_id;
        const download = this.activeDownloads.get(msgId);
        if (!download || !this.session_id) {
            return;
        }

        const index = web.chunk.chunk_index;
        if (download.received.has(index)) {
            return;
        }

        const chunkData = new Uint8Array(web.chunk.data);
        const isLast = index + 1 >= download.total_chunks;

        download.received.add(index);
        download.received_bytes += chunkData.length;
        this.update_download_progress(download.received_bytes, download.total_size, download.startTime);

        const sessionId = this.session_id;
        const ack = () =>
            this.channel.send_sftp_download_ack(this.nodeId, sessionId, download.download_id, index);

        if (download.sink.kind === 'memory') {
            download.sink.chunks.set(index, chunkData);
            // Pipeline ACK: advance the agent's sliding window so it can push the next
            // batch of chunks without waiting for an explicit per-chunk request.
            ack();
        } else {
            if (!isLast && chunkData.length !== DOWNLOAD_CHUNK_BYTES) {
                this.fail_download(
                    msgId,
                    new Error(`chunk ${index} is ${chunkData.length} bytes, expected ${DOWNLOAD_CHUNK_BYTES}`),
                );
                return;
            }

            // Acked only once it is on disk, so a slow disk slows the agent
            // instead of piling chunks up in this tab.
            const sink = download.sink;
            sink.queue = sink.queue
                .then(() => {
                    if (sink.failed) {
                        return;
                    }
                    return sink.writable
                        .write({ type: 'write', position: index * DOWNLOAD_CHUNK_BYTES, data: chunkData })
                        .then(() => {
                            if (!sink.failed) {
                                ack();
                            }
                        });
                })
                .catch((err) => this.fail_download(msgId, err));
        }

        if (download.received.size >= download.total_chunks) {
            this.finalize_download(msgId);
        }
    }

    /**
     * Pick where this download's bytes go. Runs before anything is awaited, so
     * the file picker still has the click that started the download — browsers
     * refuse `showSaveFilePicker` without one.
     *
     * There is no maximum size. Resolves `null` when the download should not
     * start: the user closed the picker, or the disk has no room for the file.
     */
    private async choose_download_sink(item: SFTPListItem): Promise<DownloadSink | null> {
        const size = item.attributes.size;
        const disk = (writable: DownloadWritable): DownloadSink => ({
            kind: 'disk',
            writable,
            queue: Promise.resolve(),
            failed: false,
        });

        if (size >= DOWNLOAD_STREAM_MIN_BYTES && this.pick_save_target) {
            try {
                return disk(await this.pick_save_target(item.name));
            } catch (err) {
                if (err instanceof Error && err.name === 'AbortError') {
                    return null;
                }
                // Refused for another reason: a cross-origin frame, a policy.
                console.warn('Save picker unavailable:', err);
            }
        }

        if (size >= DOWNLOAD_STREAM_MIN_BYTES) {
            try {
                return disk(await this.store_in_browser(item.name, size));
            } catch (err) {
                if (err instanceof NotEnoughRoom && size > DOWNLOAD_MEMORY_SAFE_BYTES) {
                    this.show_error = true;
                    this.error_message =
                        `"${item.name}" is ${this.format_size(size)}, and this browser has room for ` +
                        `${this.format_size(err.available)}. Allow this site more storage if the browser asks, ` +
                        `free some disk space, or use Chrome or Edge, which save straight to the file you pick.`;
                    return null;
                }
                // A private window or an older Safari: memory is all there is.
                console.warn('Browser storage unavailable, downloading in memory:', err);
            }
        }

        return { kind: 'memory', chunks: new Map<number, Uint8Array>() };
    }

    private async start_download(item: SFTPListItem) {
        if (!this.session_id) {
            return;
        }

        this.show_error = false;

        const sink = await this.choose_download_sink(item);
        if (!sink || !this.session_id) {
            if (sink?.kind === 'disk') {
                void sink.writable.abort().catch(() => undefined);
            }
            return;
        }

        this.selected_item = item;
        this.download_file_name = item.name;
        this.download_progress = 0;
        this.download_finished = false;
        this.download_speed = '--';
        this.show_download_modal = true;

        const msgId = this.next_msg_id();
        this.activeDownloadMsgId = msgId;
        this.activeDownloads.set(msgId, {
            filename: item.name,
            sink,
            received: new Set<number>(),
            received_bytes: 0,
            total_chunks: 0,
            total_size: 0,
            download_id: 0,
            startTime: Date.now(),
        });

        const downloadStart = new Promise<{ download_id: number; total_size: number; total_chunks: number }>((resolve, reject) => {
            const timeout = window.setTimeout(() => {
                this.pendingDownloadStarts.delete(msgId);
                reject(new Error('Download start timeout'));
            }, 10_000);

            this.pendingDownloadStarts.set(msgId, {
                timeout,
                resolve,
                reject,
            });
        });

        try {
            this.channel.send_sftp_download_start(this.nodeId, this.session_id, item.path, item.name, msgId);
            const { download_id, total_chunks, total_size } = await downloadStart;

            const download = this.activeDownloads.get(msgId);
            if (!download) {
                return;
            }

            download.download_id = download_id;
            download.total_chunks = total_chunks;
            download.total_size = total_size;
            // Pipelined: agent pushes chunks immediately after SFTPDownloadStartResponse;
            // no explicit per-chunk request is needed to start the flow.

            // An empty file has no chunks to wait for: the agent sends none.
            if (total_chunks === 0) {
                this.finalize_download(msgId);
            }
        } catch (err) {
            this.discard_download(msgId);
            this.show_error = true;
            this.error_message = err instanceof Error ? err.message : 'Failed to start download';
            this.cancel_download();
        }
    }

    /**
     * `resumable`: if the connection turns out to be gone before the agent has
     * answered, connect again and start over, once.
     */
    private async upload_file(fileToUpload: File, resumable = true) {
        if (!this.session_id) {
            return;
        }

        const uploadToken = this.activeUploadToken + 1;
        this.activeUploadToken = uploadToken;

        this.upload_file_name = fileToUpload.name;
        this.upload_progress = 0;
        this.upload_finished = false;
        this.upload_speed = '--';
        this.show_upload_modal = true;
        this.show_error = false;
        this.status = 'Uploading...';

        const chunkSize = UPLOAD_CHUNK_BYTES;
        const totalChunks = Math.max(1, Math.ceil(fileToUpload.size / chunkSize));
        const msgId = this.next_msg_id();

        const uploadStart = new Promise<number>((resolve, reject) => {
            const timeout = window.setTimeout(() => {
                this.pendingUploadStarts.delete(msgId);
                reject(new Error('Upload start timeout'));
            }, 10_000);

            this.pendingUploadStarts.set(msgId, {
                timeout,
                resolve,
                reject,
            });
        });

        this.startingUpload = resumable ? fileToUpload : undefined;

        try {
            this.channel.send_sftp_upload_start(
                this.nodeId,
                this.session_id,
                fileToUpload.name,
                this.current_dir,
                totalChunks,
                BigInt(fileToUpload.size),
                msgId,
            );

            const uploadId = await uploadStart;
            this.startingUpload = undefined;
            this.activeUploadMsgId = msgId;
            this.activeUploadId = uploadId;
            let uploadedBytes = 0;
            const startedAt = performance.now();

            // Up to UPLOAD_WINDOW chunks in flight instead of one: waiting for
            // every ack capped throughput at one chunk per round trip
            // (PHSS-PERF-001).
            await send_windowed(
                totalChunks,
                UPLOAD_WINDOW,
                async (chunkIndex) => {
                    const start = chunkIndex * chunkSize;
                    const end = Math.min(start + chunkSize, fileToUpload.size);
                    return new Uint8Array(await fileToUpload.slice(start, end).arrayBuffer());
                },
                (chunkIndex, chunkBuffer) =>
                    new Promise<void>((resolve, reject) => {
                        const key = `${uploadId}_${chunkIndex}`;
                        const timeout = window.setTimeout(() => {
                            this.pendingUploadAcks.delete(key);
                            reject(new Error(`Upload chunk ${chunkIndex + 1} timed out`));
                        }, 30_000);

                        this.pendingUploadAcks.set(key, {
                            timeout,
                            resolve: () => {
                                uploadedBytes += chunkBuffer.length;
                                if (uploadToken === this.activeUploadToken) {
                                    this.update_upload_progress(uploadedBytes, fileToUpload.size, startedAt);
                                }
                                resolve();
                            },
                            reject,
                        });

                        // The upload's msg_id rides on every chunk so the
                        // agent's error for one names the upload it ended.
                        this.channel.send_sftp_upload_chunk(
                            this.nodeId,
                            this.session_id!,
                            uploadId,
                            chunkIndex,
                            chunkBuffer.length,
                            chunkBuffer,
                            msgId,
                        );
                    }),
                () => uploadToken !== this.activeUploadToken,
            );

            this.upload_progress = 100;
            this.upload_finished = true;
            this.status = 'Connected';
            this.refresh_directory();
        } catch (err) {
            if (this.startingUpload === fileToUpload) {
                this.startingUpload = undefined;
            }
            if ((err as Error).message !== 'Upload cancelled') {
                this.show_error = true;
                this.error_message = err instanceof Error ? err.message : 'Upload failed';
            }
            this.upload_finished = false;
            if (!this.heldUpload) {
                this.status = 'Connected';
            }
        } finally {
            if (this.activeUploadMsgId === msgId) {
                this.activeUploadMsgId = undefined;
                this.activeUploadId = undefined;
            }
        }
    }

    private handle_op_result(web: ProtocolMessageWebSFTPOpResult) {
        if (web.msg_id === undefined) {
            return;
        }

        const pending = this.pendingOps.get(web.msg_id);
        if (!pending) {
            return;
        }

        window.clearTimeout(pending.timeout);
        this.pendingOps.delete(web.msg_id);
        pending.resolve(web.result);
    }

    /**
     * Send one filesystem operation and wait for its single answer.
     *
     * There are three outcomes: an `SFTPOpResult` resolves it, an `Error` frame
     * carrying the same `msg_id` rejects it, and the timeout covers the case
     * worth naming — an agent built before these frames existed logs the
     * unknown frame and drops it, so silence usually means "too old" rather
     * than "slow", and the message says so.
     */
    private run_op(
        verb: string,
        send: (msgId: number) => void,
        timeoutMs = 30_000,
    ): Promise<SFTPOpAnswer> {
        if (!this.session_id) {
            return Promise.reject(new Error('No active SFTP session.'));
        }

        const msgId = this.next_msg_id();

        return new Promise<SFTPOpAnswer>((resolve, reject) => {
            const timeout = window.setTimeout(() => {
                this.pendingOps.delete(msgId);
                reject(new Error(`Timed out trying to ${verb}. This node's agent may be too old to support it.`));
            }, timeoutMs);

            this.pendingOps.set(msgId, { verb, timeout, resolve, reject });

            try {
                send(msgId);
            } catch (err) {
                window.clearTimeout(timeout);
                this.pendingOps.delete(msgId);
                reject(err instanceof Error ? err : new Error(String(err)));
            }
        });
    }

    private error_text(err: unknown): string {
        return err instanceof Error ? err.message : String(err);
    }

    /**
     * A listing entry carries its *parent* directory in `path`, so a full path
     * is always the join of the two.
     */
    private item_path(item: SFTPListItem): string {
        return this.join_path(item.path, item.name);
    }

    private join_path(dir: string, name: string): string {
        if (!dir || dir === '/') {
            return `/${name}`;
        }

        return dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`;
    }

    /** Names the remote would reject, or that would silently mean something else. */
    private invalid_name(name: string): string {
        if (!name) {
            return 'Enter a name.';
        }

        if (name === '.' || name === '..') {
            return 'That name is reserved.';
        }

        if (name.includes('/')) {
            return 'A name cannot contain "/".';
        }

        if (name.includes('\u0000')) {
            return 'A name cannot contain a null byte.';
        }

        return '';
    }

    // SFTP carries nothing over raw tunnel data. Deliberately silent: the
    // frame is the user's traffic, and the console ends up in screen shares
    // and bug-report screenshots (PHSS-SEC-005).
    private handle_tunnel_data(_web_: ProtocolMessageWebTunnelData) {
        //
    }

    private handle_tunnel_closed(_web_: ProtocolMessageWebTunnelClosed) {
        // this.session_id = undefined;
        // this.inputMode = InputMode.Default;

        this.clear_creds_buffer();

        // this.terminal.reset();
        // this.terminal.writeln("Connection closed.");

        this.close_comms();
    }

    private open_comms() {
        const endpoint = `${this.create_web_socket_endpoint()}/api/web/ws`;
        if (this.channelFactory) {
            this.channel = this.channelFactory(endpoint, this.nodeId!, this.serverId || undefined);
        } else if (this.serverId) {
            this.channel = new PhirepassChannel(endpoint, this.nodeId!, this.serverId!);
        } else {
            this.channel = new PhirepassChannel(endpoint, this.nodeId!);
        }

        this.channel.on_connection_open(() => {
            this.connectionStateChanged.emit([ConnectionState.Connected]);
            this.channel.authenticate(this.token, this.nodeId);
            this.status = 'Authenticating...';
        });

        // A channel replaced by connect_again() closes after its successor
        // opened; its close is not this widget's.
        const channel = this.channel;
        this.channel.on_connection_close(() => {
            if (channel !== this.channel) return;
            if (this.keep_upload_through_close()) return;
            this.heldUpload = undefined;
            this.connectionStateChanged.emit([ConnectionState.Disconnected]);
            this.status = 'Disconnected';
        });

        this.channel.on_connection_error((err: Error) => {
            if (channel !== this.channel) return;
            // The close that follows decides what becomes of the upload.
            if (this.picking || this.startingUpload) return;
            this.connectionStateChanged.emit([ConnectionState.Error, err]);
            this.status = 'Error ' + err.message;
        });

        this.channel.on_connection_message((_raw_: unknown) => {
            //
        });

        this.channel.on_protocol_message((msg: ProtocolMessage) => {
            const { web } = msg.data;
            switch (web.type) {
                case ProtocolMessageType.Error:
                    this.handle_error(web);
                    break;
                case ProtocolMessageType.AuthSuccess:
                    this.handle_auth_success(web);
                    break;
                case ProtocolMessageType.TunnelOpened:
                    this.handle_tunnel_opened(web);
                    break;
                case ProtocolMessageType.TunnelClosed:
                    this.handle_tunnel_closed(web);
                    break;
                case ProtocolMessageType.TunnelData:
                    this.handle_tunnel_data(web);
                    break;
                case ProtocolMessageType.NodeWaking:
                    this.status = waking_message(web);
                    break;
                case ProtocolMessageType.NodeWoke:
                    this.status = WOKE_MESSAGE;
                    this.connect_again();
                    break;
                case ProtocolMessageType.SessionLatency:
                    this.latencyChanged.emit(session_latency(web));
                    break;
                case ProtocolMessageType.SFTPListItems:
                    this.handle_sftp_list_items(web);
                    break;
                case ProtocolMessageType.SFTPUploadStartResponse:
                    this.handle_upload_start_response(web);
                    break;
                case ProtocolMessageType.SFTPUploadChunkAck:
                    this.handle_upload_chunk_ack(web);
                    break;
                case ProtocolMessageType.SFTPDownloadStartResponse:
                    this.handle_download_start_response(web);
                    break;
                case ProtocolMessageType.SFTPDownloadChunk:
                    this.handle_download_chunk(web);
                    break;
                case ProtocolMessageType.SFTPOpResult:
                    this.handle_op_result(web);
                    break;
                default:
                    // The type only: the frame itself may be a listing or file data.
                    console.warn('Unhandled protocol message type:', (web as { type?: unknown }).type);
            }
        });
    }

    /**
     * The phone woke on another PhirePass server than this connection's (web
     * frame 121). A new connection, which the relay routes to the phone's
     * server, signs in and opens again there. Deferred a tick: the frame is
     * handled inside the channel's own callback, which must return before the
     * channel is closed.
     */
    private connect_again() {
        setTimeout(() => {
            this.reset_session_state();
            this.close_comms();
            this.open_comms();
            this.channel.connect();
        }, 0);
    }

    /** Whether a closed connection is one an upload will replace, so not yet a disconnect. */
    private keep_upload_through_close(): boolean {
        if (this.picking) {
            this.lost_while_picking = true;
            this.channel.stop_heartbeat();
            return true;
        }

        if (this.startingUpload) {
            const file = this.startingUpload;
            this.startingUpload = undefined;
            this.resume_with(file);
            return true;
        }

        return false;
    }

    /** Replace a lost connection and, once it opens, upload `file` to the folder that was open. */
    private resume_with(file?: File) {
        this.lost_while_picking = false;
        this.heldUpload = file;
        // Ended here, quietly: closing the old connection would report it as failed.
        this.pendingUploadStarts.forEach((pending) => {
            window.clearTimeout(pending.timeout);
            pending.reject(new Error('Upload cancelled'));
        });
        this.pendingUploadStarts.clear();
        this.session_id = undefined;
        this.show_loader = true;
        this.status = 'Reconnecting...';
        this.connect_again();
    }

    private forget_picked_upload() {
        this.picking = false;
        this.lost_while_picking = false;
        this.startingUpload = undefined;
        this.heldUpload = undefined;
    }

    private close_comms() {
        this.cancel_active_upload();
        this.cancel_active_download();
        this.clear_pending_operations();

        if (!this.channel) {
            return;
        }

        this.channel.stop_heartbeat();
        this.channel.disconnect();
    }

    private clear_creds_buffer() {
        // this.usernameBuffer = "";
        // this.passwordBuffer = "";
    }

    private reset_session_state() {
        // this.session_id = undefined;
        // this.inputMode = InputMode.Default;
        this.clear_creds_buffer();
    }

    private list_breadcrumb(path: string) {
        this.show_loader = true;
        this.selected_item = null;
        this.channel.send_sftp_list_data(this.nodeId, this.session_id!, path);
    }

    private go_to_parent_directory() {
        if (!this.session_id) {
            return;
        }

        if (this.current_dir === '/') {
            return;
        }

        const parent = this.breadcrumbs[this.breadcrumbs.length - 2]?.path || '/';
        this.list_breadcrumb(parent);
    }

    private refresh_directory() {
        if (!this.session_id) {
            return;
        }

        this.list_breadcrumb(this.current_dir);
    }


    private disconnect_session() {
        this.forget_picked_upload();
        this.close_comms();
        this.session_id = undefined;
        this.show_loader = false;
        this.show_content = false;
        this.breadcrumbs = [];
        this.current_dir = '.';
        this.listing = [];
        this.listing_truncated = false;
        this.rows_shown = ROWS_STEP;
        this.show_navigation = false;
        this.show_login_screen_username = false;
        this.show_login_screen_password = false;
        this.show_login_screen = false;
        this.show_upload_modal = false;
        this.show_download_modal = false;
        this.show_delete_modal = false;
        this.upload_progress = 0;
        this.download_progress = 0;
        this.upload_finished = false;
        this.download_finished = false;
        this.delete_loading = false;
        this.delete_file_name = '';
        this.delete_error = '';
        this.delete_is_dir = false;
        this.delete_recursive = false;
        this.prompt_kind = null;
        this.prompt_value = '';
        this.prompt_error = '';
        this.prompt_busy = false;
        this.chmod_target = null;
        this.chmod_error = '';
        this.chmod_busy = false;
        this.show_editor = false;
        this.editor_busy = '';
        this.editor_error = '';
        this.editor_confirm_discard = false;
        this.editor_loaded = false;
        this.filter = '';
        this.version = '';
        this.status = 'Disconnected';
    }

    private on_file_row_action(item: SFTPListItem, event: MouseEvent) {
        event.preventDefault();
        event.stopPropagation();
        if (item.kind !== 'File') {
            return;
        }

        void this.start_download(item);
    }

    private on_file_delete_action(item: SFTPListItem, event: Event) {
        event.preventDefault();
        event.stopPropagation();
        this.selected_item = item;

        this.delete_file_name = item.name;
        this.delete_is_dir = item.kind === 'Folder';
        this.delete_recursive = false;
        this.delete_error = '';
        this.delete_loading = false;
        this.show_delete_modal = true;
    }

    private cancel_delete() {
        if (this.delete_loading) {
            return;
        }

        this.show_delete_modal = false;
        this.delete_file_name = '';
        this.delete_error = '';
        this.delete_is_dir = false;
        this.delete_recursive = false;
    }

    private async confirm_delete() {
        if (this.delete_loading) {
            return;
        }

        const target = this.selected_item;
        if (!this.session_id || !target) {
            this.show_delete_modal = false;
            return;
        }

        const path = this.item_path(target);
        const recursive = this.delete_is_dir && this.delete_recursive;

        this.delete_loading = true;
        this.delete_error = '';
        this.show_error = false;
        this.status = `Deleting ${target.name}...`;

        try {
            // A recursive delete walks the tree one entry at a time over SSH,
            // so it earns a far longer leash than the other operations.
            await this.run_op(
                'delete',
                (msgId) => this.channel.send_sftp_remove(this.nodeId, this.session_id!, path, recursive, msgId),
                recursive ? 300_000 : 30_000,
            );

            this.delete_loading = false;
            this.show_delete_modal = false;
            this.delete_file_name = '';
            this.delete_is_dir = false;
            this.delete_recursive = false;
            this.status = 'Connected';
            this.refresh_directory();
        } catch (err) {
            this.delete_loading = false;
            this.delete_error = this.error_text(err);
            this.status = 'Connected';
        }
    }

    private open_mkdir() {
        if (!this.session_id) {
            return;
        }

        this.prompt_kind = 'mkdir';
        this.prompt_value = '';
        this.prompt_error = '';
        this.prompt_busy = false;
    }

    private on_rename_action(item: SFTPListItem, event: Event) {
        event.preventDefault();
        event.stopPropagation();

        if (!this.session_id) {
            return;
        }

        this.selected_item = item;
        this.prompt_kind = 'rename';
        this.prompt_value = item.name;
        this.prompt_error = '';
        this.prompt_busy = false;
    }

    private close_prompt() {
        if (this.prompt_busy) {
            return;
        }

        this.prompt_kind = null;
        this.prompt_value = '';
        this.prompt_error = '';
        this.promptInputEl = undefined;
    }

    private async submit_prompt() {
        if (this.prompt_busy || !this.session_id) {
            return;
        }

        const kind = this.prompt_kind;
        const name = this.prompt_value.trim();

        const invalid = this.invalid_name(name);
        if (invalid) {
            this.prompt_error = invalid;
            return;
        }

        const target = this.selected_item;
        if (kind === 'rename' && target && name === target.name) {
            this.close_prompt();
            return;
        }

        this.prompt_busy = true;
        this.prompt_error = '';
        this.show_error = false;

        try {
            if (kind === 'mkdir') {
                const path = this.join_path(this.current_dir, name);
                this.status = `Creating ${name}...`;
                await this.run_op('create the folder', (msgId) =>
                    this.channel.send_sftp_mkdir(this.nodeId, this.session_id!, path, msgId));
            } else if (kind === 'rename' && target) {
                // `to` is a full path, so the same call would move the entry if
                // the dialog ever offered a destination directory.
                const from = this.item_path(target);
                const to = this.join_path(target.path, name);
                this.status = `Renaming ${target.name}...`;
                await this.run_op('rename', (msgId) =>
                    this.channel.send_sftp_rename(this.nodeId, this.session_id!, from, to, msgId));
            } else {
                this.prompt_busy = false;
                this.close_prompt();
                return;
            }

            this.prompt_busy = false;
            this.prompt_kind = null;
            this.prompt_value = '';
            this.promptInputEl = undefined;
            this.status = 'Connected';
            this.refresh_directory();
        } catch (err) {
            this.prompt_busy = false;
            this.prompt_error = this.error_text(err);
            this.status = 'Connected';
        }
    }

    private on_chmod_action(item: SFTPListItem, event: Event) {
        event.preventDefault();
        event.stopPropagation();

        if (!this.session_id) {
            return;
        }

        this.selected_item = item;
        this.chmod_target = item;
        this.chmod_mode = (item.attributes.permissions ?? 0) & 0o7777;
        this.chmod_error = '';
        this.chmod_busy = false;
    }

    private close_chmod() {
        if (this.chmod_busy) {
            return;
        }

        this.chmod_target = null;
        this.chmod_error = '';
    }

    private toggle_chmod_bit(bit: number) {
        if (this.chmod_busy) {
            return;
        }

        this.chmod_mode = (this.chmod_mode ^ bit) & 0o7777;
    }

    private on_chmod_octal_input(value: string) {
        const digits = value.trim();

        if (!/^[0-7]{1,4}$/.test(digits)) {
            this.chmod_error = 'Enter up to four octal digits, 0-7.';
            return;
        }

        this.chmod_error = '';
        this.chmod_mode = parseInt(digits, 8) & 0o7777;
    }

    private async submit_chmod() {
        const target = this.chmod_target;
        if (this.chmod_busy || !this.session_id || !target) {
            return;
        }

        const path = this.item_path(target);
        const mode = this.chmod_mode & 0o7777;

        this.chmod_busy = true;
        this.chmod_error = '';
        this.show_error = false;
        this.status = `Setting permissions on ${target.name}...`;

        try {
            await this.run_op('change permissions', (msgId) =>
                this.channel.send_sftp_chmod(this.nodeId, this.session_id!, path, mode, msgId));

            this.chmod_busy = false;
            this.chmod_target = null;
            this.status = 'Connected';
            this.refresh_directory();
        } catch (err) {
            this.chmod_busy = false;
            this.chmod_error = this.error_text(err);
            this.status = 'Connected';
        }
    }

    private async on_edit_action(item: SFTPListItem, event: Event) {
        event.preventDefault();
        event.stopPropagation();

        if (!this.session_id || item.kind !== 'File') {
            return;
        }

        const path = this.item_path(item);

        this.selected_item = item;
        this.show_editor = true;
        this.editorPath = path;
        this.editor_name = item.name;
        this.editor_text = '';
        this.editor_saved_text = '';
        this.editor_error = '';
        this.editor_confirm_discard = false;
        this.editor_loaded = false;
        this.editor_busy = 'loading';
        this.status = `Opening ${item.name}...`;

        try {
            const answer = await this.run_op(
                'open the file',
                (msgId) => this.channel.send_sftp_read_file(this.nodeId, this.session_id!, path, msgId),
                60_000,
            );

            if (answer.result !== 'FileContents') {
                throw new Error('The agent answered without any file contents.');
            }

            const text = this.decode_text(
                answer.contents instanceof Uint8Array ? answer.contents : new Uint8Array(answer.contents),
            );

            this.editor_text = text;
            this.editor_saved_text = text;
            this.editor_loaded = true;
            this.editor_busy = '';
            this.status = 'Connected';
        } catch (err) {
            this.editor_busy = '';
            this.editor_error = this.error_text(err);
            this.status = 'Connected';
        }
    }

    /**
     * Refuse binary rather than mangle it. A lossy decode looks fine on screen
     * and then writes replacement characters over the real bytes on save, so
     * anything that is not valid UTF-8 is sent to the download button instead.
     */
    private decode_text(bytes: Uint8Array): string {
        if (bytes.includes(0)) {
            throw new Error('This looks like a binary file. Download it instead of editing it here.');
        }

        try {
            return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch {
            throw new Error('This file is not valid UTF-8. Download it instead of editing it here.');
        }
    }

    private editor_is_dirty(): boolean {
        return this.editor_loaded && this.editor_text !== this.editor_saved_text;
    }

    private close_editor(force = false) {
        if (this.editor_busy === 'saving') {
            return;
        }

        if (!force && this.editor_is_dirty()) {
            this.editor_confirm_discard = true;
            return;
        }

        this.show_editor = false;
        this.editor_confirm_discard = false;
        this.editor_loaded = false;
        this.editorPath = '';
        this.editor_name = '';
        this.editor_text = '';
        this.editor_saved_text = '';
        this.editor_error = '';
        this.editor_busy = '';
        this.editorTextEl = undefined;
    }

    private async save_editor() {
        if (this.editor_busy || !this.session_id || !this.editorPath) {
            return;
        }

        const path = this.editorPath;
        const text = this.editor_text;

        this.editor_busy = 'saving';
        this.editor_error = '';
        this.show_error = false;
        this.status = `Saving ${this.editor_name}...`;

        try {
            await this.run_op(
                'save the file',
                (msgId) =>
                    this.channel.send_sftp_write_file(
                        this.nodeId,
                        this.session_id!,
                        path,
                        new TextEncoder().encode(text),
                        msgId,
                    ),
                60_000,
            );

            this.editor_saved_text = text;
            this.editor_busy = '';
            this.status = 'Connected';
            this.refresh_directory();
        } catch (err) {
            this.editor_busy = '';
            this.editor_error = this.error_text(err);
            this.status = 'Connected';
        }
    }

    private toggle_sort(key: SortKey) {
        this.rows_shown = ROWS_STEP;

        if (this.sort_key === key) {
            this.sort_asc = !this.sort_asc;
            return;
        }

        this.sort_key = key;
        this.sort_asc = true;
    }

    /**
     * Folders stay above files whichever way the sort runs: a listing that
     * scatters directories through the files is harder to scan, not more sorted.
     */
    private visible_listing(): Array<SFTPListItem> {
        const needle = this.filter.trim().toLowerCase();
        const rows = this.sorted_listing();
        return needle ? rows.filter((item) => item.name.toLowerCase().includes(needle)) : rows;
    }

    private sorted_listing(): Array<SFTPListItem> {
        const { listing, sort_key: key, sort_asc: asc } = this;
        if (this.sorted?.listing === listing && this.sorted.key === key && this.sorted.asc === asc) {
            return this.sorted.rows;
        }

        const direction = asc ? 1 : -1;
        const rows = [...listing].sort((a, b) => {
            if (a.kind !== b.kind) {
                return a.kind === 'Folder' ? -1 : 1;
            }

            switch (key) {
                case 'size':
                    return direction * ((a.attributes.size ?? 0) - (b.attributes.size ?? 0));
                case 'modified':
                    return direction * ((a.attributes.modified ?? 0) - (b.attributes.modified ?? 0));
                default:
                    return direction * by_name.compare(a.name, b.name);
            }
        });
        this.sorted = { listing, key, asc, rows };
        return rows;
    }

    private sort_indicator(key: SortKey): string {
        if (this.sort_key !== key) {
            return '';
        }

        return this.sort_asc ? ' \u25b2' : ' \u25bc';
    }

    /** Keyboard shortcuts, scoped to the file table so the page keeps its own. */
    private on_listing_keydown(event: KeyboardEvent) {
        if (this.prompt_kind || this.chmod_target || this.show_editor || this.show_delete_modal) {
            return;
        }

        const item = this.selected_item;

        switch (event.key) {
            case 'Backspace':
                event.preventDefault();
                this.go_to_parent_directory();
                break;
            case 'F5':
                event.preventDefault();
                this.refresh_directory();
                break;
            case 'F2':
                if (item) {
                    event.preventDefault();
                    this.on_rename_action(item, event);
                }
                break;
            case 'Delete':
                if (item) {
                    event.preventDefault();
                    this.on_file_delete_action(item, event);
                }
                break;
            case 'Enter':
                if (item) {
                    event.preventDefault();
                    this.list_directory(item);
                }
                break;
        }
    }

    private on_modal_keydown(event: KeyboardEvent, close: () => void) {
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            close();
        }
    }

    /** Focus a dialog's field as it appears, without re-focusing on every render. */
    private focus_once<T extends HTMLElement>(el: T | null, current: T | undefined, keep: (el?: T) => void) {
        if (!el || el === current) {
            return;
        }

        keep(el);
        requestAnimationFrame(() => el.focus());
    }

    private open_upload_picker() {
        this.picking = true;
        this.lost_while_picking = false;
        this.uploadInputEl?.click();
    }

    /** The chooser was closed without a file. */
    private on_upload_dismissed = () => {
        this.picking = false;
        if (this.lost_while_picking) {
            this.resume_with();
        }
    };

    private on_upload_selected(event: Event) {
        const input = event.target as HTMLInputElement;
        const selectedFile = input.files?.[0];

        if (!selectedFile) {
            this.on_upload_dismissed();
            return;
        }

        this.picking = false;
        if (this.lost_while_picking) {
            this.resume_with(selectedFile);
        } else {
            void this.upload_file(selectedFile);
        }
        input.value = '';
    }

    private cancel_upload() {
        this.startingUpload = undefined;
        this.heldUpload = undefined;
        this.cancel_active_upload();
        this.show_upload_modal = false;
        this.upload_file_name = '';
        this.upload_speed = '--';
        this.status = 'Connected';
        this.refresh_directory();
    }

    private cancel_download() {
        this.cancel_active_download();
        this.show_download_modal = false;
        this.download_file_name = '';
        this.download_speed = '--';
        this.status = 'Connected';
        this.refresh_directory();
    }

    private is_selected(item: SFTPListItem): boolean {
        if (!this.selected_item) {
            return false;
        }

        return this.selected_item.path === item.path &&
            this.selected_item.name === item.name;
    }

    private list_directory(entry: SFTPListItem) {
        if (!this.session_id) {
            console.warn('No active session. Cannot list directory.');
            return;
        }

        if (entry.kind === 'File') {
            console.warn('Cannot list directory of a file. Ignoring click.');
            this.selected_item = entry;
            return;
        }

        const path = this.item_path(entry);
        if (path === this.current_dir) {
            console.warn('Already in this directory. Ignoring click.');
            return;
        }

        this.show_loader = true;
        this.selected_item = null;

        this.channel.send_sftp_list_data(this.nodeId, this.session_id!, path);
    }

    /**
     * Decimal units, 1 MB = 1,000,000 bytes: what KB, MB and GB mean, and what
     * the file managers on macOS and most Linux desktops show for the same file.
     */
    private format_size(size: number | undefined): string {
        if (size === undefined || Number.isNaN(size)) {
            return '-';
        }

        if (size < 1000) {
            return `${size} B`;
        }

        const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
        let value = size;
        let unitIndex = -1;

        // 999.95 and up would round to "1000.0" of this unit; it is 1.00 of the next.
        while ((unitIndex < 0 || value >= 999.95) && unitIndex < units.length - 1) {
            value /= 1000;
            unitIndex += 1;
        }

        const rounded = value >= 10 ? value.toFixed(1) : value.toFixed(2);
        return `${rounded} ${units[unitIndex]}`;
    }

    private mode_type_to_char(mode: number, kind?: SFTPListItem['kind']): string {
        const S_IFMT = 0o170000;
        const type = mode & S_IFMT;

        switch (type) {
            case 0o140000: return 's';
            case 0o120000: return 'l';
            case 0o100000: return '-';
            case 0o060000: return 'b';
            case 0o040000: return 'd';
            case 0o020000: return 'c';
            case 0o010000: return 'p';
            default:
                return kind === 'Folder' ? 'd' : '-';
        }
    }

    private format_permissions(permissions: number | string | undefined, kind?: SFTPListItem['kind']): string {
        if (permissions === undefined || permissions === null) {
            return '-';
        }

        if (typeof permissions === 'string') {
            const value = permissions.trim();

            if (/^[bcdlps-][rwxStTs-]{9}$/.test(value)) {
                return value;
            }

            if (/^[0-7]{3,4}$/.test(value)) {
                const mode = parseInt(value, 8);
                return this.format_permissions(mode, kind);
            }

            if (/^\d+$/.test(value)) {
                const mode = parseInt(value, 10);
                return this.format_permissions(mode, kind);
            }

            return value || '-';
        }

        const mode = permissions;
        const typeChar = this.mode_type_to_char(mode, kind);

        const chars = [
            mode & 0o400 ? 'r' : '-',
            mode & 0o200 ? 'w' : '-',
            mode & 0o100 ? 'x' : '-',
            mode & 0o040 ? 'r' : '-',
            mode & 0o020 ? 'w' : '-',
            mode & 0o010 ? 'x' : '-',
            mode & 0o004 ? 'r' : '-',
            mode & 0o002 ? 'w' : '-',
            mode & 0o001 ? 'x' : '-',
        ];

        if (mode & 0o4000) {
            chars[2] = chars[2] === 'x' ? 's' : 'S';
        }

        if (mode & 0o2000) {
            chars[5] = chars[5] === 'x' ? 's' : 'S';
        }

        if (mode & 0o1000) {
            chars[8] = chars[8] === 'x' ? 't' : 'T';
        }

        return `${typeChar}${chars.join('')}`;
    }

    render() {
        const rows = this.visible_listing();
        const more = rows.length - this.rows_shown;

        return (
            <Host class={{
                'default': !this.max,
                'max': this.max,
            }}>
                <section class="listing">
                    {!this.hideHeader &&
                        <header>
                            <section class="title">
                                <img src={svg} alt="SFTP Client" />
                                <div class="text">
                                    <div class="name">{this.name}</div>
                                    <div class="description">{this.description}</div>
                                </div>
                            </section>
                            <section class="actions">
                                <div class="action" onClick={() => this.toggle_max()}>
                                    <img src={max} alt="Maximize" />
                                </div>
                            </section>
                        </header>
                    }
                    <main>
                        {this.show_navigation && <nav class="navigation">
                            {/* Keyed on the folder: a new one starts scrolled to its end. */}
                            <div class="breadcrumbs" key={this.current_dir}>
                                <div class="path">
                                    {this.breadcrumbs.map((crumb, index, breadcrumbs) => (
                                        <span key={index} class="breadcrumb-container">
                                            <span key={index} onClick={() => this.list_breadcrumb(crumb.path)} class="breadcrumb">{crumb.label}</span>
                                            {index < breadcrumbs.length - 1 && <img class="arrow" src={chevron} />}
                                        </span>
                                    ))}
                                </div>
                            </div>
                            <section class="actions" aria-label="SFTP actions">
                                <input
                                    class="filter"
                                    type="search"
                                    autocorrect="off"
                                    autocapitalize="none"
                                    autoComplete="off"
                                    placeholder="Filter"
                                    aria-label="Filter this directory"
                                    value={this.filter}
                                    onInput={(event) => {
                                        this.filter = (event.target as HTMLInputElement).value;
                                        this.rows_shown = ROWS_STEP;
                                    }}
                                />
                                <button type="button" class="action" onClick={() => this.go_to_parent_directory()} title="Go to parent directory" aria-label="Go to parent directory">
                                    <img src={go_up} alt="Go up" />
                                </button>
                                <button type="button" class="action" onClick={() => this.refresh_directory()} title="Refresh" aria-label="Refresh">
                                    <img src={refresh} alt="Refresh" />
                                </button>
                                <button type="button" class="action" onClick={() => this.open_mkdir()} title="New folder" aria-label="New folder">
                                    <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                        <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"></path>
                                        <line x1="12" x2="12" y1="10" y2="16"></line>
                                        <line x1="9" x2="15" y1="13" y2="13"></line>
                                    </svg>
                                </button>
                                <button type="button" class="action" onClick={() => this.open_upload_picker()} title="Upload" aria-label="Upload">
                                    <img src={upload} alt="Upload" />
                                </button>
                                <button type="button" class="action disconnect" onClick={() => this.disconnect_session()} title="Disconnect" aria-label="Disconnect">
                                    DISCONNECT
                                </button>
                            </section>
                        </nav>}
                        <input
                            type="file"
                            ref={(el) => {
                                this.uploadInputEl = el as HTMLInputElement;
                                // Stencil's JSX types have no onCancel. Added once,
                                // however often this ref runs: it is the same function.
                                el?.addEventListener('cancel', this.on_upload_dismissed);
                            }}
                            onChange={(event) => this.on_upload_selected(event)}
                            style={{ display: 'none' }}
                        />
                        {this.show_content && <div
                            class="content"
                            tabindex={0}
                            onKeyDown={(event) => this.on_listing_keydown(event)}
                        >
                            <table>
                                <thead>
                                    <tr>
                                        <th class="sortable" onClick={() => this.toggle_sort('name')} title="Sort by name">Name{this.sort_indicator('name')}</th>
                                        <th class="sortable" onClick={() => this.toggle_sort('size')} title="Sort by size">Size{this.sort_indicator('size')}</th>
                                        <th>Permissions</th>
                                        <th>Owner</th>
                                        <th class="sortable" onClick={() => this.toggle_sort('modified')} title="Sort by modified date">Modified{this.sort_indicator('modified')}</th>
                                        <th class="action-col" aria-label="Actions"></th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {rows.slice(0, this.rows_shown).map((item, index) => (
                                        <tr key={index} class={{
                                            'selected': this.is_selected(item),
                                        }} onClick={() => this.list_directory(item)}>
                                            <td>
                                                {item.kind === 'Folder' ? <img class="kind" src={folder} alt="Folder" /> : <img class="kind" src={file} alt="File" />}
                                                <span class={`name ${item.kind.toLowerCase()}`}>{item.name}</span>
                                            </td>
                                            <td>{item.kind === 'Folder' ? '-' : this.format_size(item.attributes.size)}</td>
                                            <td>{this.format_permissions(item.attributes.permissions, item.kind)}</td>
                                            <td>{item.attributes.user ?? '-'}</td>
                                            <td>{new Date(item.attributes.modified * 1000).toLocaleString()}</td>
                                            <td class="action-col">
                                                <div class="file-actions">
                                                    {item.kind === 'File' &&
                                                        <button
                                                            type="button"
                                                            class="file-action"
                                                            onClick={(event) => this.on_edit_action(item, event)}
                                                            title="Edit"
                                                            aria-label={`Edit ${item.name}`}
                                                        >
                                                            <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                                                <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path>
                                                                <path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4Z"></path>
                                                            </svg>
                                                        </button>
                                                    }
                                                    {item.kind === 'File' &&
                                                        <button
                                                            type="button"
                                                            class="file-action"
                                                            onClick={(event) => this.on_file_row_action(item, event)}
                                                            title="Download"
                                                            aria-label={`Download ${item.name}`}
                                                        >
                                                            <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                                                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                                                                <polyline points="7 10 12 15 17 10"></polyline>
                                                                <line x1="12" x2="12" y1="15" y2="3"></line>
                                                            </svg>
                                                        </button>
                                                    }
                                                    <button
                                                        type="button"
                                                        class="file-action"
                                                        onClick={(event) => this.on_rename_action(item, event)}
                                                        title="Rename"
                                                        aria-label={`Rename ${item.name}`}
                                                    >
                                                        <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                                            <path d="M12 20h9"></path>
                                                            <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"></path>
                                                        </svg>
                                                    </button>
                                                    <button
                                                        type="button"
                                                        class="file-action"
                                                        onClick={(event) => this.on_chmod_action(item, event)}
                                                        title="Permissions"
                                                        aria-label={`Change permissions on ${item.name}`}
                                                    >
                                                        <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                                            <rect width="18" height="11" x="3" y="11" rx="2" ry="2"></rect>
                                                            <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
                                                        </svg>
                                                    </button>
                                                    <button
                                                        type="button"
                                                        class="file-action delete"
                                                        onClick={(event) => this.on_file_delete_action(item, event)}
                                                        title="Delete"
                                                        aria-label={`Delete ${item.name}`}
                                                    >
                                                        <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                                            <polyline points="3 6 5 6 21 6"></polyline>
                                                            <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                                                            <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path>
                                                            <line x1="10" x2="10" y1="11" y2="17"></line>
                                                            <line x1="14" x2="14" y1="11" y2="17"></line>
                                                        </svg>
                                                    </button>
                                                </div>
                                            </td>
                                        </tr>
                                    ))}
                                    {rows.length === 0 &&
                                        <tr class="note">
                                            <td colSpan={6}>{this.filter ? `Nothing here matches "${this.filter}".` : 'This directory is empty.'}</td>
                                        </tr>
                                    }
                                    {more > 0 &&
                                        <tr class="note">
                                            <td colSpan={6}>
                                                {`Showing ${this.rows_shown.toLocaleString()} of ${rows.length.toLocaleString()}. `}
                                                <button type="button" class="show-more" onClick={() => this.rows_shown += ROWS_STEP}>
                                                    {`Show ${Math.min(more, ROWS_STEP).toLocaleString()} more`}
                                                </button>
                                            </td>
                                        </tr>
                                    }
                                    {this.listing_truncated &&
                                        <tr class="note truncated">
                                            <td colSpan={6}>{`This directory is too big to list in full. Only ${this.listing.length.toLocaleString()} of its entries are here, and the filter and sorting cover only those.`}</td>
                                        </tr>
                                    }
                                </tbody>
                            </table>
                        </div>}
                        {this.show_loader && <div class="loader">Loading...</div>}
                        {this.show_error && <div class="error">{this.error_message}</div>}
                    </main>
                    <footer>
                        <section class="status">
                            {this.status}
                            {this.selected_item && <span class="selected-item">{this.selected_item.name}</span>}
                        </section>
                        <section class="version">{this.version ? `Version: ${this.version}` : ''}</section>
                    </footer>
                </section>
                {this.show_login_screen &&
                    <section class={{
                        'creds': true,
                        'blurred': this.show_login_screen,
                    }}>
                        <form class="auth" onSubmit={(event) => {
                            const formData = new FormData(event.target as HTMLFormElement);

                            let username = undefined;
                            if (this.show_login_screen_username) {
                                username = formData.get('username') as string;
                            }

                            let password = undefined;
                            if (this.show_login_screen_password) {
                                password = formData.get('password') as string;
                            }

                            this.channel.open_sftp_tunnel(this.nodeId, this.serviceId, username, password);

                            this.show_login_screen_username = false;
                            this.show_login_screen_password = false;
                            this.show_login_screen = false;
                            this.show_loader = true;

                            event.stopPropagation();
                            event.preventDefault();
                        }}>
                            <div class="title">SFTP Connection</div>
                            {this.show_login_screen_username &&
                                <div>
                                    <label htmlFor="username">Username</label>
                                    <input autocorrect="off" autocapitalize="none" autoComplete="off" id="username" name="username" type="text" placeholder="" />
                                </div>
                            }
                            {this.show_login_screen_password &&
                                <div>
                                    <label htmlFor="password">Password</label>
                                    <input autocorrect="off" autocapitalize="none" autoComplete="off" id="password" name="password" type="password" placeholder="" />
                                </div>
                            }
                            <div>
                                <button type="submit">Connect</button>
                            </div>
                        </form>
                    </section>
                }
                {this.show_upload_modal &&
                    <section class={{
                        'upload-modal': true,
                        'visible': this.show_upload_modal,
                    }}>
                        <div class="upload-dialog" role="dialog" aria-modal="true" aria-label="Upload progress">
                            <div class="title">Uploading File</div>
                            <div class="file-name" title={this.upload_file_name}>{this.upload_file_name}</div>
                            <div class="progress-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={this.upload_progress}>
                                <div class="progress-fill" style={{ width: `${this.upload_progress}%` }}></div>
                            </div>
                            <div class="progress-meta">
                                <div class="progress-speed">{this.upload_speed}</div>
                                <div class="progress-value">{this.format_percent(this.upload_progress)}</div>
                            </div>
                            <button
                                type="button"
                                class={{
                                    'cancel': true,
                                    'finished': this.upload_finished,
                                }}
                                onClick={() => this.cancel_upload()}
                            >
                                {this.upload_finished ? 'Close' : 'Cancel'}
                            </button>
                        </div>
                    </section>
                }
                {this.show_download_modal &&
                    <section class={{
                        'download-modal': true,
                        'visible': this.show_download_modal,
                    }}>
                        <div class="download-dialog" role="dialog" aria-modal="true" aria-label="Download progress">
                            <div class="title">Downloading File</div>
                            <div class="file-name" title={this.download_file_name}>{this.download_file_name}</div>
                            <div class="progress-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={this.download_progress}>
                                <div class="progress-fill" style={{ width: `${this.download_progress}%` }}></div>
                            </div>
                            <div class="progress-meta">
                                <div class="progress-speed">{this.download_speed}</div>
                                <div class="progress-value">{this.format_percent(this.download_progress)}</div>
                            </div>
                            <button
                                type="button"
                                class={{
                                    'cancel': true,
                                    'finished': this.download_finished,
                                }}
                                onClick={() => this.cancel_download()}
                            >
                                {this.download_finished ? 'Close' : 'Cancel'}
                            </button>
                        </div>
                    </section>
                }
                {this.show_delete_modal &&
                    <section class={{
                        'delete-modal': true,
                        'visible': this.show_delete_modal,
                    }}>
                        <div
                            class="delete-dialog"
                            role="dialog"
                            aria-modal="true"
                            aria-label="Delete confirmation"
                            tabindex={-1}
                            onKeyDown={(event) => this.on_modal_keydown(event, () => this.cancel_delete())}
                        >
                            <div class="title">{this.delete_is_dir ? 'Delete Folder' : 'Delete File'}</div>
                            <div class="message">
                                {this.delete_loading
                                    ? (this.delete_recursive ? 'Deleting the folder and everything in it...' : 'Deleting...')
                                    : `Are you sure you want to delete this ${this.delete_is_dir ? 'folder' : 'file'}?`}
                            </div>
                            <div class="file-name" title={this.delete_file_name}>{this.delete_file_name}</div>
                            {this.delete_is_dir &&
                                <label class="checkline">
                                    <input
                                        type="checkbox"
                                        checked={this.delete_recursive}
                                        disabled={this.delete_loading}
                                        onChange={(event) => this.delete_recursive = (event.target as HTMLInputElement).checked}
                                    />
                                    <span>Delete everything inside it too</span>
                                </label>
                            }
                            {!this.delete_is_dir || this.delete_recursive ? null :
                                <div class="hint">Without this, the remote refuses a folder that is not empty.</div>
                            }
                            {this.delete_error && <div class="dialog-error">{this.delete_error}</div>}
                            {this.delete_loading &&
                                <div class="delete-loader" aria-hidden="true">
                                    <span class="spinner"></span>
                                </div>
                            }
                            <div class="modal-actions">
                                <button type="button" class="btn secondary" onClick={() => this.cancel_delete()} disabled={this.delete_loading}>Cancel</button>
                                <button type="button" class="btn destructive" onClick={() => this.confirm_delete()} disabled={this.delete_loading}>{this.delete_loading ? 'Deleting...' : 'Delete'}</button>
                            </div>
                        </div>
                    </section>
                }
                {this.prompt_kind &&
                    <section class="prompt-modal visible">
                        <div
                            class="prompt-dialog"
                            role="dialog"
                            aria-modal="true"
                            aria-label={this.prompt_kind === 'mkdir' ? 'New folder' : 'Rename'}
                            tabindex={-1}
                            onKeyDown={(event) => this.on_modal_keydown(event, () => this.close_prompt())}
                        >
                            <div class="title">{this.prompt_kind === 'mkdir' ? 'New Folder' : 'Rename'}</div>
                            <div class="message">
                                {this.prompt_kind === 'mkdir'
                                    ? `Create a folder in ${this.current_dir}`
                                    : 'Give it a new name. Existing names are not overwritten.'}
                            </div>
                            <form onSubmit={(event) => { event.preventDefault(); event.stopPropagation(); void this.submit_prompt(); }}>
                                <input
                                    class="dialog-input"
                                    type="text"
                                    autocorrect="off"
                                    autocapitalize="none"
                                    autoComplete="off"
                                    spellcheck={false}
                                    aria-label="Name"
                                    disabled={this.prompt_busy}
                                    value={this.prompt_value}
                                    onInput={(event) => this.prompt_value = (event.target as HTMLInputElement).value}
                                    ref={(el) => this.focus_once(el as HTMLInputElement, this.promptInputEl, (kept) => this.promptInputEl = kept)}
                                />
                                {this.prompt_error && <div class="dialog-error">{this.prompt_error}</div>}
                                <div class="modal-actions">
                                    <button type="button" class="btn secondary" onClick={() => this.close_prompt()} disabled={this.prompt_busy}>Cancel</button>
                                    <button type="submit" class="btn primary" disabled={this.prompt_busy}>
                                        {this.prompt_busy ? 'Working...' : (this.prompt_kind === 'mkdir' ? 'Create' : 'Rename')}
                                    </button>
                                </div>
                            </form>
                        </div>
                    </section>
                }
                {this.chmod_target &&
                    <section class="prompt-modal visible">
                        <div
                            class="prompt-dialog"
                            role="dialog"
                            aria-modal="true"
                            aria-label="Change permissions"
                            tabindex={-1}
                            onKeyDown={(event) => this.on_modal_keydown(event, () => this.close_chmod())}
                        >
                            <div class="title">Permissions</div>
                            <div class="file-name" title={this.chmod_target.name}>{this.chmod_target.name}</div>
                            <table class="perm-grid">
                                <thead>
                                    <tr>
                                        <th aria-label="Class"></th>
                                        <th>Read</th>
                                        <th>Write</th>
                                        <th>Execute</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {[
                                        { label: 'Owner', read: 0o400, write: 0o200, exec: 0o100 },
                                        { label: 'Group', read: 0o040, write: 0o020, exec: 0o010 },
                                        { label: 'Other', read: 0o004, write: 0o002, exec: 0o001 },
                                    ].map((row) => (
                                        <tr key={row.label}>
                                            <th scope="row">{row.label}</th>
                                            {[row.read, row.write, row.exec].map((bit) => (
                                                <td key={bit}>
                                                    <input
                                                        type="checkbox"
                                                        aria-label={`${row.label} ${bit}`}
                                                        disabled={this.chmod_busy}
                                                        checked={(this.chmod_mode & bit) !== 0}
                                                        onChange={() => this.toggle_chmod_bit(bit)}
                                                    />
                                                </td>
                                            ))}
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                            <div class="perm-special">
                                {[
                                    { label: 'setuid', bit: 0o4000 },
                                    { label: 'setgid', bit: 0o2000 },
                                    { label: 'sticky', bit: 0o1000 },
                                ].map((special) => (
                                    <label key={special.label} class="checkline">
                                        <input
                                            type="checkbox"
                                            disabled={this.chmod_busy}
                                            checked={(this.chmod_mode & special.bit) !== 0}
                                            onChange={() => this.toggle_chmod_bit(special.bit)}
                                        />
                                        <span>{special.label}</span>
                                    </label>
                                ))}
                            </div>
                            <div class="perm-octal">
                                <label htmlFor="chmod-octal">Octal</label>
                                <input
                                    id="chmod-octal"
                                    class="dialog-input"
                                    type="text"
                                    autocorrect="off"
                                    autocapitalize="none"
                                    autoComplete="off"
                                    spellcheck={false}
                                    maxlength={4}
                                    disabled={this.chmod_busy}
                                    value={this.chmod_mode.toString(8).padStart(4, '0')}
                                    onInput={(event) => this.on_chmod_octal_input((event.target as HTMLInputElement).value)}
                                />
                                <span class="perm-preview">{this.format_permissions(this.chmod_mode, this.chmod_target.kind)}</span>
                            </div>
                            {this.chmod_error && <div class="dialog-error">{this.chmod_error}</div>}
                            <div class="modal-actions">
                                <button type="button" class="btn secondary" onClick={() => this.close_chmod()} disabled={this.chmod_busy}>Cancel</button>
                                <button type="button" class="btn primary" onClick={() => void this.submit_chmod()} disabled={this.chmod_busy}>
                                    {this.chmod_busy ? 'Applying...' : 'Apply'}
                                </button>
                            </div>
                        </div>
                    </section>
                }
                {this.show_editor &&
                    <section class="editor-modal visible">
                        <div
                            class="editor-dialog"
                            role="dialog"
                            aria-modal="true"
                            aria-label={`Editing ${this.editor_name}`}
                            tabindex={-1}
                            onKeyDown={(event) => {
                                if ((event.ctrlKey || event.metaKey) && event.key === 's') {
                                    event.preventDefault();
                                    void this.save_editor();
                                    return;
                                }
                                this.on_modal_keydown(event, () => this.close_editor());
                            }}
                        >
                            <div class="editor-head">
                                <div class="title">{this.editor_name}{this.editor_is_dirty() ? ' *' : ''}</div>
                                <button type="button" class="editor-close" onClick={() => this.close_editor()} aria-label="Close editor" disabled={this.editor_busy === 'saving'}>x</button>
                            </div>
                            {this.editor_busy === 'loading'
                                ? <div class="editor-loading">Loading...</div>
                                : <textarea
                                    class="editor-text"
                                    spellcheck={false}
                                    autocorrect="off"
                                    autocapitalize="none"
                                    autoComplete="off"
                                    aria-label="File contents"
                                    disabled={this.editor_busy === 'saving' || !this.editor_loaded}
                                    value={this.editor_text}
                                    onInput={(event) => this.editor_text = (event.target as HTMLTextAreaElement).value}
                                    ref={(el) => this.focus_once(el as HTMLTextAreaElement, this.editorTextEl, (kept) => this.editorTextEl = kept)}
                                ></textarea>
                            }
                            {this.editor_error && <div class="dialog-error">{this.editor_error}</div>}
                            {this.editor_confirm_discard &&
                                <div class="dialog-error">Unsaved changes. Close anyway?</div>
                            }
                            <div class="modal-actions">
                                {this.editor_confirm_discard
                                    ? <button type="button" class="btn destructive" onClick={() => this.close_editor(true)}>Discard</button>
                                    : <button type="button" class="btn secondary" onClick={() => this.close_editor()} disabled={this.editor_busy === 'saving'}>Close</button>
                                }
                                <button
                                    type="button"
                                    class="btn primary"
                                    onClick={() => void this.save_editor()}
                                    disabled={!!this.editor_busy || !this.editor_is_dirty()}
                                >
                                    {this.editor_busy === 'saving' ? 'Saving...' : 'Save'}
                                </button>
                            </div>
                        </div>
                    </section>
                }
            </Host>
        );
    }
}
