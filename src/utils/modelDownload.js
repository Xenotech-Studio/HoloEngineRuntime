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

// A canvas and its inspector can mount separate same-origin iframes for the
// same output. Share only the status of each refresh command, never model bytes. The second viewer starts its normal revalidation after the first
// has consumed the response and the HTTP cache can serve it.
const pendingRepairsKey = Symbol.for('hololab.pendingModelRepairs');
function pendingRepairs() {
  if (typeof window === 'undefined') return null;
  let owner = window;
  try {
    if (window.parent.location.origin === window.location.origin) owner = window.parent;
  } catch { /* Cross-origin embed: scope the repair to this document. */ }
  return owner[pendingRepairsKey] ??= new Map();
}

async function claimRepair(url, refresh, signal) {
  const repairs = pendingRepairs();
  if (!repairs) return { cache: 'reload' };
  const key = new URL(url, window.location.href);
  key.hash = '';
  const requestKey = JSON.stringify([key.href, refresh]);
  const pending = repairs.get(requestKey);
  if (pending) {
    const result = await pending;
    signal?.throwIfAborted();
    if (result === 'complete') return { cache: 'no-cache' };
    if (result !== 'cancelled') throw new Error('无法重新取得完整的模型响应');
    return claimRepair(url, refresh, signal);
  }
  let resolve;
  const completion = new Promise(done => { resolve = done; });
  repairs.set(requestKey, completion);
  return {
    cache: 'reload',
    release(result) {
      resolve(result);
      if (result === 'cancelled') repairs.delete(requestKey);
      else {
        // Keep the command outcome briefly for a sibling iframe whose JS
        // starts after the first transfer finishes (common for small models).
        const owner = window.parent === window ? window : window.parent;
        try { owner.setTimeout(() => repairs.delete(requestKey), 30_000); }
        catch { window.setTimeout(() => repairs.delete(requestKey), 30_000); }
      }
    },
  };
}

export async function openModelDownload(url, options) {
  const { signal, onProgress, refresh } = options ?? {};
  let loadedBytes = 0, totalBytes = null, lastReport = -Infinity, ended = false;
  const emit = (phase, force = false) => {
    const now = performance.now();
    if (force || now - lastReport >= 100) {
      lastReport = now;
      onProgress?.({ phase, loadedBytes, totalBytes });
    }
  };
  emit('downloading', true);
  // Explicit result refresh bypasses and replaces the cache for this URL.
  // Ordinary loads revalidate the existing HTTP cache entry.
  const repair = refresh ? await claimRepair(url, refresh, signal) : { cache: 'no-cache' };
  let response, source;
  try {
    response = await fetch(url, { mode: 'cors', credentials: 'same-origin', cache: repair.cache, signal });
    if (response.status !== 200 && !(repair.cache !== 'reload' && response.status === 206 && downloadTotal(response) !== null)) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`${response.status} ${response.statusText} - Unable to load model`);
    }
    totalBytes = downloadTotal(response);
    emit('downloading', true);
    source = response.body?.getReader();
    if (!source) throw new Error('Model response has no readable body');
  } catch (error) {
    repair.release?.(signal?.aborted ? 'cancelled' : 'failed');
    throw error;
  }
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
      finally {
        source.releaseLock();
        repair.release?.(ended ? 'complete' : signal?.aborted ? 'cancelled' : 'failed');
      }
    },
  };
}
