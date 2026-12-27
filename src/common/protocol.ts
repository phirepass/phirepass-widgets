import { ErrorType } from 'phirepass-channel';

export type ProtocolMessageWebError = {
    kind: ErrorType;
    message: string;
    msg_id?: number;
    type: 'Error';
};

export type ProtocolMessageWebAuthSuccess = {
    cid: string;
    version: string;
    msg_id?: number;
    type: 'AuthSuccess';
};

export type ProtocolMessageWebTunnelOpened = {
    sid: number;
    msg_id?: number;
    type: 'TunnelOpened';
};

export type ProtocolMessageWebTunnelClosed = {
    sid: number;
    msg_id?: number;
    type: 'TunnelClosed';
};

export type ProtocolMessageWebTunnelData = {
    node_id: string;
    sid: number;
    data: Uint8Array;
    type: 'TunnelData';
};

/**
 * Answer to `open_rdp_tunnel`, in place of `TunnelOpened`.
 *
 * RDP bytes never cross the control socket: the browser's RDP client opens its
 * own WebSocket at `/api/web/rdp/{node_id}` and presents `ticket` inside its
 * RDCleanPath request, which is the only authorisation channel that client has.
 * The ticket is single-use and expires after 60s, so it has to be handed to the
 * client promptly.
 */
export type ProtocolMessageWebRDPAuthorized = {
    sid: number;
    ticket: string;
    msg_id?: number;
    type: 'RDPAuthorized';
};

export type SFTPListItem = {
    name: string;
    path: string;
    kind: 'Folder' | 'File';
    items: Array<SFTPListItem>;
    attributes: {
        size: number;
        uid: number;
        user: string;
        gid: number;
        group: string;
        permissions: number;
        atime: number;
        modified: number;
    };
};

export type ProtocolMessageWebSFTPListItems = {
    path: string;
    sid: number;
    dir: SFTPListItem;
    msg_id?: number;
    /** The folder holds more than the agent sends; the rest is missing from `dir`. */
    truncated?: boolean;
    type: 'SFTPListItems';
};

export type ProtocolMessageWebSFTPDownloadStartResponse = {
    msg_id?: number;
    response: {
        download_id: number;
        total_size: number;
        total_chunks: number;
    };
    type: 'SFTPDownloadStartResponse';
};

export type ProtocolMessageWebSFTPDownloadChunk = {
    msg_id?: number;
    chunk: {
        chunk_index: number;
        chunk_size: number;
        data: number[];
    };
    type: 'SFTPDownloadChunk';
};

export type ProtocolMessageWebSFTPUploadStartResponse = {
    msg_id?: number;
    response: {
        upload_id: number;
    };
    type: 'SFTPUploadStartResponse';
};

/**
 * The answer to a one-shot filesystem operation — mkdir, rename, chmod, remove,
 * read, write. A failure comes back as a plain `Error` frame carrying the same
 * `msg_id` instead, so this type has no failure shape.
 *
 * `contents` is the raw bytes of the file, as a plain array over the wire.
 */
export type ProtocolMessageWebSFTPOpResult = {
    sid: number;
    msg_id?: number;
    result:
        | { result: 'Done' }
        | { result: 'FileContents'; path: string; contents: number[] | Uint8Array };
    type: 'SFTPOpResult';
};

export type ProtocolMessageWebSFTPUploadChunkAck = {
    msg_id?: number;
    upload_id: number;
    chunk_index: number;
    type: 'SFTPUploadChunkAck';
};

/**
 * The node is a sleeping phone: PhirePass sent it a push to wake it and holds
 * the open for up to `seconds`. The open's own answer follows, or an `Error`
 * if the phone does not come back in time.
 */
export type ProtocolMessageWebNodeWaking = {
    node_id: string;
    msg_id?: number;
    seconds: number;
    type: 'NodeWaking';
};

/**
 * After `NodeWaking`: the phone is back, but on another PhirePass server than
 * this connection's, so the open cannot finish here. The widget connects
 * again, which reaches the phone's server, and opens again there.
 */
export type ProtocolMessageWebNodeWoke = {
    node_id: string;
    msg_id?: number;
    type: 'NodeWoke';
};

/**
 * How far away this browser and the node are from PhirePass, both measured by
 * the server. Sent when a session opens and every few seconds until it closes.
 */
export type ProtocolMessageWebSessionLatency = {
    node_id: string;
    sid: number;
    browser_ms?: number | null;
    node_ms?: number | null;
    type: 'SessionLatency';
};

export type ProtocolMessage = {
    version: number;
    encoding: 'MessagePack' | 'JSON';
    data: {
        web:
            | ProtocolMessageWebError
            | ProtocolMessageWebAuthSuccess
            | ProtocolMessageWebNodeWaking
            | ProtocolMessageWebNodeWoke
            | ProtocolMessageWebSessionLatency
            | ProtocolMessageWebTunnelOpened
            | ProtocolMessageWebTunnelData
            | ProtocolMessageWebTunnelClosed
            | ProtocolMessageWebRDPAuthorized
            | ProtocolMessageWebSFTPListItems
            | ProtocolMessageWebSFTPDownloadStartResponse
            | ProtocolMessageWebSFTPDownloadChunk
            | ProtocolMessageWebSFTPUploadStartResponse
            | ProtocolMessageWebSFTPUploadChunkAck
            | ProtocolMessageWebSFTPOpResult;
    };
};

export enum ProtocolMessageType {
    Error = 'Error',
    AuthSuccess = 'AuthSuccess',
    TunnelOpened = 'TunnelOpened',
    TunnelClosed = 'TunnelClosed',
    TunnelData = 'TunnelData',
    RDPAuthorized = 'RDPAuthorized',
    SFTPListItems = 'SFTPListItems',
    SFTPDownloadStartResponse = 'SFTPDownloadStartResponse',
    SFTPDownloadChunk = 'SFTPDownloadChunk',
    SFTPUploadStartResponse = 'SFTPUploadStartResponse',
    SFTPUploadChunkAck = 'SFTPUploadChunkAck',
    SFTPOpResult = 'SFTPOpResult',
    NodeWaking = 'NodeWaking',
    NodeWoke = 'NodeWoke',
    SessionLatency = 'SessionLatency',
}

/** What a widget shows while a sleeping phone is woken. */
export function waking_message(web: ProtocolMessageWebNodeWaking): string {
    return `Waking the phone, this can take up to ${web.seconds} seconds…`;
}

/** What a widget shows while it connects again to a phone that woke elsewhere. */
export const WOKE_MESSAGE = 'The phone is awake. Connecting again…';

/** What `latencyChanged` carries: round trips in whole milliseconds. */
export type SessionLatency = {
    /** Browser to node and back, or `null` unless both halves are known. */
    totalMs: number | null;
    /** The browser's half. */
    browserMs: number | null;
    /** The node's half. `null` for an agent too old to be measured. */
    nodeMs: number | null;
};

export function session_latency(web: ProtocolMessageWebSessionLatency): SessionLatency {
    const browserMs = web.browser_ms ?? null;
    const nodeMs = web.node_ms ?? null;
    return {
        totalMs: browserMs === null || nodeMs === null ? null : browserMs + nodeMs,
        browserMs,
        nodeMs,
    };
}

export enum InputMode {
    Username,
    Password,
    Default,
}

export enum ConnectionState {
    Disconnected = 'disconnected',
    Connected = 'connected',
    Error = 'error',
}

export { ErrorType as ProtocolMessageError };
