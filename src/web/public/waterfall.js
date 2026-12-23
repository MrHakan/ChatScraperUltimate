import { css, heat } from '/shared/palette.js';
import { BINS, BINS_PER_SOURCE, binOf, decodeLevels, intensity } from '/shared/spectrum.js';
import { splitAddress } from '/shared/text.js';
import { $, h } from './dom.js';

const ROW_HEIGHT = 5;
const ROW_MS = 2000;
const MIN_COLUMN = 4;

/**
 * Time runs down, channels run across. A channel keeps its column, so a busy
 * chat draws a line and a found server is labelled where it was heard.
 */
export class Waterfall {
    constructor({ onPick }) {
        this.onPick = onPick;
        this.canvas = $('#waterfall');
        this.tags = $('#tags');
        this.tuned = $('#tuned');
        this.names = new Map();
        this.rows = [];
        new ResizeObserver(() => this.draw()).observe(this.canvas);
        this.canvas.addEventListener('pointermove', event => this.#tune(event));
        this.canvas.addEventListener('pointerleave', () => { this.tuned.hidden = true; });
    }

    setChannels(source, channels) {
        for (const bin of this.names.keys()) if ((bin >= BINS_PER_SOURCE) === (source === 'kick')) this.names.delete(bin);
        for (const channel of channels) {
            const bin = binOf(source, channel);
            if (!this.names.has(bin)) this.names.set(bin, []);
            this.names.get(bin).push(channel);
        }
    }

    reset(rows) {
        this.rows = [];
        for (const row of rows) this.#add(row);
        this.draw();
    }

    add(row) {
        this.#add(row);
        this.draw();
    }

    /** Folds the one-second rows into the taller steps that are drawn. */
    #add({ time, levels, hits }) {
        const slot = Math.floor(time / ROW_MS);
        let row = this.rows.at(-1);
        if (row?.slot !== slot) {
            row = { slot, levels: new Array(BINS).fill(0), hits: [] };
            this.rows.push(row);
            if (this.rows.length > 120) this.rows.shift();
        }
        decodeLevels(levels).forEach((level, bin) => { row.levels[bin] = Math.max(row.levels[bin], level); });
        row.hits.push(...hits);
    }

    draw() {
        const { canvas, rows } = this;
        const width = canvas.clientWidth;
        const height = canvas.clientHeight;
        if (!width || !rows.length) return;
        const scale = window.devicePixelRatio || 1;
        if (canvas.width !== Math.round(width * scale) || canvas.height !== Math.round(height * scale)) {
            canvas.width = Math.round(width * scale);
            canvas.height = Math.round(height * scale);
        }
        const context = canvas.getContext('2d');
        context.setTransform(scale, 0, 0, scale, 0, 0);
        context.clearRect(0, 0, width, height);
        // Narrow screens share a column between neighbors to keep blocks visible.
        const share = Math.max(1, Math.ceil(MIN_COLUMN * BINS / width));
        const column = width / BINS * share;
        const newest = rows.at(-1).slot;
        const tags = [];
        for (let i = rows.length - 1; i >= 0; i--) {
            const row = rows[i];
            const y = (newest - row.slot) * ROW_HEIGHT;
            if (y >= height) break;
            for (let bin = 0; bin < BINS; bin += share) {
                const level = Math.max(...row.levels.slice(bin, bin + share));
                if (!level) continue;
                context.fillStyle = css(heat(bin < BINS_PER_SOURCE ? 'twitch' : 'kick', intensity(level)));
                context.fillRect(bin / share * column, y, column - 1, ROW_HEIGHT - 1);
            }
            for (const [bin, address] of row.hits) tags.push({ key: `${row.slot}:${bin}:${address}`, address, x: bin * width / BINS, y });
        }
        this.#drawTags(tags, width, height);
    }

    /** Labels are buttons, so they can be focused, read aloud and clicked. */
    #drawTags(tags, width, height) {
        const existing = new Map([...this.tags.children].map(element => [element.dataset.key, element]));
        const placed = [];
        for (const { key, address, x, y } of tags) {
            let element = existing.get(key);
            if (!element) {
                element = h('button', { type: 'button', title: address, onclick: () => this.onPick(address) }, splitAddress(address)[0]);
                element.dataset.key = key;
                this.tags.append(element);
            }
            existing.delete(key);
            const { offsetWidth, offsetHeight } = element;
            const flip = x + offsetWidth > width;
            const left = Math.max(0, flip ? x - offsetWidth : x);
            const crowded = y + offsetHeight > height || placed.some(p => left < p.left + p.width + 4 && p.left < left + offsetWidth + 4 && Math.abs(p.y - y) < offsetHeight + 2);
            element.classList.toggle('flip', flip);
            element.style.transform = `translate(${left}px, ${y}px)`;
            element.style.visibility = crowded ? 'hidden' : '';
            if (!crowded) placed.push({ left, width: offsetWidth, y });
        }
        for (const element of existing.values()) element.remove();
    }

    /** Names the channels under the pointer. */
    #tune(event) {
        const { width } = this.canvas.getBoundingClientRect();
        const bin = Math.min(BINS - 1, Math.max(0, Math.floor(event.offsetX / width * BINS)));
        const names = this.names.get(bin) ?? [];
        this.tuned.hidden = !names.length;
        this.tuned.textContent = names.slice(0, 6).join(', ') + (names.length > 6 ? ` and ${names.length - 6} more` : '');
        const onLeft = bin < BINS / 2;
        this.tuned.style.left = onLeft ? `${event.offsetX + 12}px` : 'auto';
        this.tuned.style.right = onLeft ? 'auto' : `${width - event.offsetX + 12}px`;
    }
}
