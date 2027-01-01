/** A `Blob` has a copy of the bytes it is made of: this much is there twice. */
const PIECE = 1024 * 1024;

/**
 * Makes one `Blob` of bytes that come bit by bit. Made in one go, it would be a
 * second copy of them all while the first is still there. One made of smaller
 * ones only refers to those.
 */
export class BlobWriter {
  private readonly blobs: Blob[] = [];
  private chunks: Uint8Array<ArrayBuffer>[] = [];
  private size = 0;

  add(...chunks: Uint8Array<ArrayBuffer>[]): void {
    for (const chunk of chunks) {
      this.chunks.push(chunk);
      this.size += chunk.byteLength;
      if (this.size >= PIECE) this.close();
    }
  }

  /** All of it. Nothing can be added any more. */
  toBlob(type: string): Blob {
    if (this.size > 0) this.close();
    return new Blob(this.blobs, { type });
  }

  private close(): void {
    this.blobs.push(new Blob(this.chunks));
    this.chunks = [];
    this.size = 0;
  }
}
