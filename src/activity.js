import { EventEmitter } from 'node:events';
import { BINS, binOf, encodeLevels } from './shared/spectrum.js';

const HISTORY = 240;
/** More labels than this would not fit on any screen. */
const MAX_HITS = 40;

/** Counts messages per channel position, one row per second, for the waterfall. */
export class Activity extends EventEmitter {
    constructor() {
        super();
        this.history = [];
        this.#clear();
    }

    #levels;
    #hits;
    #timer = null;

    #clear() {
        this.#levels = new Uint32Array(BINS);
        this.#hits = [];
    }

    start() {
        this.#timer ??= setInterval(() => this.tick(), 1000).unref();
    }

    stop() {
        clearInterval(this.#timer);
        this.#timer = null;
    }

    heard(source, channel) {
        this.#levels[binOf(source, channel)]++;
    }

    hit(source, channel, address) {
        if (this.#hits.length < MAX_HITS) this.#hits.push([binOf(source, channel), address]);
    }

    tick(time = Date.now()) {
        const row = { time, levels: encodeLevels(this.#levels), hits: this.#hits };
        this.#clear();
        this.history.push(row);
        if (this.history.length > HISTORY) this.history.shift();
        this.emit('row', row);
        return row;
    }
}
