/** One response/reader for model download, shared by PLY and streaming SplaTV. */
export function downloadTotal(response) {
  const encoding = response.headers.get('content-encoding');
  // CORS may expose Content-Length while hiding Content-Encoding. In that
  // case the length could describe compressed bytes, unlike reader values.
  if (response.type === 'cors' && encoding === null) return null;
  if (encoding && encoding.toLowerCase() !== 'identity') return null;
  const raw = response.headers.get('content-length');
  const length = /^\d+$/.test(raw || '') ? Number(raw) : null;
  if (response.status === 206) {
    const range = /^bytes 0-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') || '');
    if (!range || Number(range[1]) + 1 !== Number(range[2])) return null;
    const total = Number(range[2]);
    return Number.isSafeInteger(total) && total > 0 && (length === null || length === total) ? total : null;
  }
  return Number.isSafeInteger(length) && length >= 0 ? length : null;
}

export async function openModelDownload(url, { signal, onProgress } = {}) {
  let loadedBytes = 0, totalBytes = null, lastReport = -Infinity, ended = false;
  const emit = (phase, force = false) => {
    const now = performance.now();
    if (force || now - lastReport >= 100) {
      lastReport = now;
      onProgress?.({ phase, loadedBytes, totalBytes });
    }
  };
  emit('downloading', true);
  // Validate the current representation on each load, retaining HTTP cache
  // storage/conditional requests. Never add a random URL nonce or persist bytes.
  const response = await fetch(url, { mode: 'cors', credentials: 'same-origin', cache: 'no-cache', signal });
  if (response.status !== 200 && !(response.status === 206 && downloadTotal(response) !== null)) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`${response.status} ${response.statusText} - Unable to load model`);
  }
  totalBytes = downloadTotal(response);
  emit('downloading', true);
  const source = response.body?.getReader();
  if (!source) throw new Error('Model response has no readable body');
  const reader = {
    async read() {
      signal?.throwIfAborted();
      const result = await source.read();
      signal?.throwIfAborted();
      if (result.done) {
        if (totalBytes !== null && loadedBytes !== totalBytes) throw new Error('Truncated model response');
        ended = true;
        emit('processing', true);
      } else {
        loadedBytes += result.value.byteLength;
        // A proxy/encoding mismatch must not produce a fabricated percentage.
        if (totalBytes !== null && loadedBytes > totalBytes) totalBytes = null;
        emit('downloading');
      }
      return result;
    },
  };
  return {
    response, reader,
    async finish() { while (!ended) { await reader.read(); } },
    async arrayBuffer() {
      const parts = [];
      while (!ended) { const part = await reader.read(); if (!part.done) parts.push(part.value); }
      const bytes = new Uint8Array(loadedBytes);
      let offset = 0;
      for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
      return bytes.buffer;
    },
    async close() {
      try { if (!ended) await source.cancel(); }
      catch { /* Aborted transports are already closed. */ }
      finally { source.releaseLock(); }
    },
  };
}
