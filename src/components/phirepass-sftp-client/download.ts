// Download sizing shared by the SFTP client and its tests. Kept out of the
// component module because Stencil allows a @Component file one export.

/**
 * Bytes per download chunk. Must match the agent's `CHUNK_SIZE`
 * (`phirepass-rs/agent/src/sftp/mod.rs`): a disk download writes chunk `n` at
 * `n * DOWNLOAD_CHUNK_BYTES`, and a non-final chunk of any other length fails
 * the download rather than writing a file with holes in it.
 */
export const DOWNLOAD_CHUNK_BYTES = 64 * 1024;

/**
 * At or above this size a download streams to a file the user picks, where the
 * browser can (`showSaveFilePicker`), instead of being held in memory.
 */
export const DOWNLOAD_STREAM_MIN_BYTES = 64 * 1024 * 1024;

/**
 * The most a download may hold in memory. Assembling the Blob briefly needs
 * about twice this, so above it a browser that cannot stream to disk is told
 * so rather than left to crash the tab.
 */
export const DOWNLOAD_MEMORY_MAX_BYTES = 512 * 1024 * 1024;

/** The slice of `FileSystemWritableFileStream` a disk download uses. */
export type DownloadWritable = {
    write(data: { type: 'write'; position: number; data: Uint8Array }): Promise<void>;
    close(): Promise<void>;
    abort(reason?: unknown): Promise<void>;
};
