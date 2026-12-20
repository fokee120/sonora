export interface IAudioStorage {
  name: string;
  save(trackId: string, blob: Blob, mimeType?: string): Promise<void>;
  get(trackId: string): Promise<Blob | null>;
  getPlaybackUrl(trackId: string): Promise<string | null>;
  revokePlaybackUrl(url: string): void;
  delete(trackId: string): Promise<void>;
  has(trackId: string): Promise<boolean>;
  clear(): Promise<void>;
  /** Absolute sandbox path for native playback/downloads, when file-backed. */
  getFilePath?(trackId: string): Promise<string | null>;
  getFileSize?(trackId: string): Promise<number>;
  /** Path a native URLSession download should write to, when file-backed. */
  prepareDownloadPath?(trackId: string, mimeType?: string): Promise<{ relativePath: string; absolutePath: string }>;
}
