/**
 * Content-Length as a byte count; undefined unless it is plain decimal digits.
 * Digits beyond the safe integer range are infinitely over any cap.
 */
function declaredLength(res: Response): number | undefined {
  const raw = res.headers.get("content-length")?.trim();
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : Number.POSITIVE_INFINITY;
}

/**
 * Reads at most `limit` bytes of a response body; null when it is larger.
 * A Content-Length of plain decimal digits is checked first, and the stream is
 * cancelled the moment it passes the cap, so an oversize body is never
 * buffered. When the length is declared the body is read into one buffer of
 * that size; a body that turns out longer than declared falls back to
 * collecting chunks. Cancels are guarded, so a failing cancel still yields null.
 */
export async function readCapped(
  res: Response,
  limit: number,
): Promise<ArrayBuffer | null> {
  const declared = declaredLength(res);
  if (declared !== undefined && declared > limit) {
    await discardBody(res);
    return null;
  }
  if (!res.body) {
    const whole = await res.arrayBuffer();
    return whole.byteLength > limit ? null : whole;
  }
  const reader = res.body.getReader();
  let chunks: Uint8Array[] = [];
  let total = 0;
  let prealloc = declared === undefined ? undefined : new Uint8Array(declared);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.byteLength > limit) {
      await cancelReader(reader);
      return null;
    }
    if (prealloc && total + value.byteLength <= prealloc.byteLength) {
      prealloc.set(value, total);
    } else {
      if (prealloc) {
        // Longer than declared: keep what is filled and continue on chunks.
        chunks = total > 0 ? [prealloc.subarray(0, total)] : [];
        prealloc = undefined;
      }
      chunks.push(value);
    }
    total += value.byteLength;
  }
  if (prealloc) {
    return total === prealloc.byteLength
      ? (prealloc.buffer as ArrayBuffer)
      : prealloc.buffer.slice(0, total);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out.buffer;
}

async function cancelReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<void> {
  try {
    await reader.cancel();
  } catch {
    // Nothing to release.
  }
}

/** Cancels an unread body so the connection is released; never throws. */
export async function discardBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // Nothing to release.
  }
}
