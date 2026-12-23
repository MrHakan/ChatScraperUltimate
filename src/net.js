import { setTimeout as delay } from 'node:timers/promises';

export class HttpError extends Error {
    constructor(status) {
        super(`HTTP ${status}`);
        this.status = status;
    }
}

/** Whether the same request may work a little later. */
export const isTemporary = error => !(error instanceof HttpError) || error.status === 429 || error.status >= 500;

/** How long a throttled or failing server asked us to wait, capped at 30 seconds. */
function retryDelay(response, attempt) {
    const header = response?.headers.get('retry-after');
    const seconds = header ? Number(header) : NaN;
    const date = header ? Date.parse(header) : NaN;
    const wait = Number.isFinite(seconds) ? seconds * 1000
        : Number.isFinite(date) ? date - Date.now()
            : 500 * 2 ** attempt;
    return Math.max(100, Math.min(wait, 30000));
}

/**
 * Fetches JSON with a timeout, cancellation and bounded retries for network
 * errors, 429 and 5xx. Response bodies never end up in error messages.
 */
export async function requestJson(url, options = {}, { signal, retries = 2, timeoutMs = 15000, fetchImpl = fetch } = {}) {
    for (let attempt = 0; ; attempt++) {
        signal?.throwIfAborted();
        const timeout = AbortSignal.timeout(timeoutMs);
        let response;
        try {
            response = await fetchImpl(url, { ...options, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
            if (response.ok) return response.status === 204 ? null : await response.json();
        } catch (error) {
            if (signal?.aborted || attempt >= retries) throw error;
            await delay(retryDelay(null, attempt), undefined, { signal });
            continue;
        }
        await response.body?.cancel();
        const refusal = new HttpError(response.status);
        if (!isTemporary(refusal) || attempt >= retries) throw refusal;
        await delay(retryDelay(response, attempt), undefined, { signal });
    }
}

/** Runs `worker` over `items`, at most `limit` at a time. */
export async function forEachLimit(items, limit, worker) {
    const queue = items.values();
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        for (const item of queue) await worker(item);
    }));
}

export function chunk(items, size) {
    return Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
}
