import { emitKeypressEvents } from 'node:readline';

const ZERO_WIDTH = /^[\p{Mn}\p{Me}\p{Cf}]$/u;
const WIDE = /^[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]$/u;

// Nothing below U+0300 is wide or combining, and that is nearly all text.
const charWidth = char => (char < '\u0300' ? 1 : ZERO_WIDTH.test(char) ? 0 : WIDE.test(char) ? 2 : 1);

export function textWidth(text) {
    let width = 0;
    for (const char of text) width += charWidth(char);
    return width;
}

/** Cuts text to a number of columns, ending in an ellipsis when it was longer. */
export function fit(text, columns) {
    if (textWidth(text) <= columns) return text;
    let kept = '';
    let width = 0;
    for (const char of text) {
        width += charWidth(char);
        if (width > columns - 1) break;
        kept += char;
    }
    return columns > 0 ? `${kept}…` : '';
}

/** Breaks text into lines at spaces, and inside words only when they are too long. */
export function wrap(text, columns) {
    const lines = [];
    let line = '';
    for (let word of text.split(' ')) {
        if (line && textWidth(line) + 1 + textWidth(word) > columns) { lines.push(line); line = ''; }
        while (textWidth(word) > columns) {
            let head = '';
            for (const char of word) {
                if (textWidth(head + char) > columns) break;
                head += char;
            }
            if (!head) break;
            lines.push(head);
            word = word.slice(head.length);
        }
        line = line ? `${line} ${word}` : word;
    }
    return [...lines, line];
}

/** Nearest color of the 256-color cube for terminals without true color. */
function to256(color) {
    const level = value => (value < 48 ? 0 : value < 115 ? 1 : Math.floor((value - 35) / 40));
    return 16 + 36 * level(color >> 16) + 6 * level((color >> 8) & 255) + level(color & 255);
}

/**
 * A grid of colored characters that only sends the cells that changed.
 * Draw everything with `clear`, `fill` and `text`, then call `flush`.
 */
export class Screen {
    constructor({ input = process.stdin, output = process.stdout } = {}) {
        this.input = input;
        this.output = output;
        this.depth = output.getColorDepth?.() ?? 24;
        this.#resize();
    }

    #cells = [];
    #shown = [];
    #isOpen = false;
    #onResize = null;
    #onKey = null;

    #resize() {
        this.width = this.output.columns || 80;
        this.height = this.output.rows || 24;
        this.#cells = Array.from({ length: this.width * this.height }, () => ({ char: ' ', fg: 0, bg: 0, bold: false }));
        this.#shown = [];
    }

    open({ onKey, onResize }) {
        this.#isOpen = true;
        this.#onKey = (char, key) => onKey({ char, name: key?.name, ctrl: Boolean(key?.ctrl), shift: Boolean(key?.shift) });
        this.#onResize = () => { this.#resize(); this.output.write('\x1b[2J'); onResize(); };
        emitKeypressEvents(this.input, { escapeCodeTimeout: 50 });
        this.input.setRawMode?.(true);
        this.input.on('keypress', this.#onKey);
        this.input.resume();
        this.output.on('resize', this.#onResize);
        // Alternate screen, hidden cursor, no line wrap.
        this.output.write('\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[2J');
    }

    close() {
        if (!this.#isOpen) return;
        this.#isOpen = false;
        this.input.off('keypress', this.#onKey);
        this.input.setRawMode?.(false);
        this.input.pause();
        this.output.off('resize', this.#onResize);
        this.output.write('\x1b[0m\x1b[?7h\x1b[?25h\x1b[?1049l');
    }

    title(text) { this.output.write(`\x1b]2;${text}\x07`); }

    /** Asks the terminal to put text on the clipboard (OSC 52). */
    copy(text) { this.output.write(`\x1b]52;c;${Buffer.from(text).toString('base64')}\x07`); }

    /** Writes one cell. Covering half of a wide character blanks its other half. */
    #put(x, y, content) {
        const i = y * this.width + x;
        const cell = this.#cells[i];
        if (cell.char === '' && x > 0 && content.char !== '') this.#cells[i - 1].char = ' ';
        if (x + 1 < this.width && this.#cells[i + 1].char === '') this.#cells[i + 1].char = ' ';
        Object.assign(cell, content, { bg: content.bg ?? cell.bg });
    }

    fill(x, y, width, height, bg) {
        for (let row = Math.max(0, y); row < Math.min(this.height, y + height); row++) {
            for (let column = Math.max(0, x); column < Math.min(this.width, x + width); column++) {
                this.#put(column, row, { char: ' ', fg: bg, bg, bold: false });
            }
        }
    }

    /** Draws one line and returns the column after it. Keeps the background unless told otherwise. */
    text(x, y, text, { fg, bg, bold = false, max = this.width - x } = {}) {
        if (y < 0 || y >= this.height || max <= 0) return x;
        for (const char of fit(text, Math.min(max, this.width - x))) {
            const width = charWidth(char);
            if (!width) continue;
            for (let i = 0; i < width; i++) this.#put(x + i, y, { char: i ? '' : char, fg, bg, bold });
            x += width;
        }
        return x;
    }

    /** Two stacked pixels in one cell. */
    pixels(x, y, top, bottom) {
        this.#put(x, y, { char: '▀', fg: top, bg: bottom, bold: false });
    }

    #style({ fg, bg, bold }) {
        if (this.depth < 4) return `\x1b[0${bold ? ';1' : ''}m`;
        const code = this.depth >= 24
            ? (kind, color) => `${kind};2;${color >> 16};${(color >> 8) & 255};${color & 255}`
            : (kind, color) => `${kind};5;${to256(color)}`;
        return `\x1b[0;${bold ? '1;' : ''}${code(38, fg)};${code(48, bg)}m`;
    }

    flush() {
        if (!this.#isOpen) return;
        let out = '';
        let style = null;
        let cursor = -1;
        this.#cells.forEach((cell, i) => {
            const key = `${cell.char}|${cell.fg}|${cell.bg}|${cell.bold}`;
            if (this.#shown[i] === key) return;
            this.#shown[i] = key;
            if (cell.char === '') return;
            if (cursor !== i) out += `\x1b[${Math.floor(i / this.width) + 1};${(i % this.width) + 1}H`;
            const next = this.#style(cell);
            if (next !== style) out += style = next;
            out += cell.char;
            cursor = (i + 1) % this.width ? i + textWidth(cell.char) : -1;
        });
        // Synchronized output keeps terminals from showing half a frame.
        if (out) this.output.write(`\x1b[?2026h${out}\x1b[0m\x1b[?2026l`);
    }

    /** What is drawn right now, for tests and screenshots. */
    get lines() { return Array.from({ length: this.height }, (_, y) => this.#cells.slice(y * this.width, (y + 1) * this.width).map(cell => cell.char).join('')); }
    get cells() { return this.#cells; }
}
