import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const FIRST_RETRY = 30_000;

/**
 * Something that can be listened to. Subclasses implement `scan(signal)` and
 * hand over everything they read with `say()`; deciding what matters is the
 * engine's job.
 *
 * A source is either stopped or running. There is no pause: every subclass
 * remembers how far it read, so stopping and starting again loses nothing.
 */
export class Source extends EventEmitter {
    constructor(name, { log = () => {} } = {}) {
        super();
        this.name = name;
        this.log = (level, message) => log(level, message, name);
        this.status = { name, state: 'stopped', phase: null, error: null, channels: 0, liveChats: 0, liveTarget: 0, nextScanAt: null, lastScanAt: null };
    }

    #controller = null;
    #loop = null;
    #round = null;

    get scanMinutes() { return 10; }

    /**
     * Reads one round of everything. Must reject when `signal` aborts. Returning
     * `{ again: true }` starts the next round without the usual wait.
     */
    async scan() { throw new Error('scan() is not implemented'); }
    /** Releases connections. Called after the loop has ended. */
    async close() {}

    say(text) { this.emit('text', { source: this.name, ...text }); }

    set(changes) {
        Object.assign(this.status, changes);
        this.emit('status', this.status);
    }

    start() {
        if (this.#loop) return;
        this.#controller = new AbortController();
        this.set({ state: 'running', phase: 'Starting', error: null });
        this.#loop = this.#run(this.#controller.signal);
    }

    async stop() {
        if (!this.#loop) return;
        this.#controller.abort();
        await this.#loop;
        await this.close();
        this.#loop = null;
        this.set({ state: 'stopped', phase: null, error: null, nextScanAt: null, liveChats: 0, liveTarget: 0 });
    }

    /** Begins a new round at once, whether waiting or in the middle of one. */
    scanNow() { this.#round?.abort(); }

    async #run(signal) {
        let failures = 0;
        while (!signal.aborted) {
            this.#round = new AbortController();
            const round = AbortSignal.any([signal, this.#round.signal]);
            this.set({ nextScanAt: null });
            let wait = this.scanMinutes * 60_000;
            try {
                if ((await this.scan(round))?.again) wait = 0;
                failures = 0;
                this.set({ error: null, lastScanAt: new Date().toISOString() });
            } catch (error) {
                if (round.aborted) continue;
                wait = Math.min(wait, FIRST_RETRY * 2 ** failures++);
                this.log('error', error.message);
                this.set({ error: error.message });
            }
            if (signal.aborted) return;
            if (!wait) continue;
            this.set({ phase: null, nextScanAt: new Date(Date.now() + wait).toISOString() });
            await delay(wait, undefined, { signal: round }).catch(() => {});
        }
    }
}
