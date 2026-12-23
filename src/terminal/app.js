import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../engine.js';
import { toCsv, toJson } from '../ledger.js';
import { COLORS, heat } from '../shared/palette.js';
import { SORT_NAMES, nextFilter, sourcesOf } from '../shared/query.js';
import { BINS, BINS_PER_SOURCE, decodeLevels, intensity } from '../shared/spectrum.js';
import { PLACES, SOURCE_NAMES, ago, describeSource, describeStatus, plural, sightingUrl, splitAddress } from '../shared/text.js';
import { Screen, fit, textWidth, wrap } from './screen.js';

const VIEWS = ['servers', 'mentions', 'log'];
const LEVELS = ['all', 'warn', 'error'];
const NOTICE_MS = 4000;
const FRAME_MS = 40;
/** Seconds of history in one waterfall pixel. */
const ROW_SECONDS = 2;

const HELP = [
    ['Servers', [
        ['↑ ↓  j k', 'Choose a server'], ['Enter', 'Read where it was mentioned'], ['/', 'Search addresses, channels and messages'],
        ['V  T  O', 'Change source, status or sort order'], ['F', 'Add to favorites'], ['A', 'Archive, or restore from the archive'],
        ['C', 'Copy the address'], ['G', 'Ask the server whether it is online'], ['L', 'Open the stream or replay in the browser'], ['E  Ctrl+E', 'Save the list as JSON or CSV'],
    ]],
    ['Listening', [['S', 'Start or stop everything'], ['1  2', 'Start or stop Twitch or Kick'], ['R', 'Scan again now']]],
    ['Workspace', [['Tab', 'Servers, mentions, log'], ['W', 'Open the web console'], ['Esc', 'Go back'], ['Q', 'Quit']]],
];

export class Terminal {
    constructor(engine, { consoleUrl, openBrowser = () => {}, onQuit = () => {}, screen = new Screen(), exportDir = path.join(DATA_DIR, 'exports') } = {}) {
        Object.assign(this, { engine, consoleUrl, openBrowser, onQuit, screen, exportDir });
        this.view = 'servers';
        this.filters = { search: '', source: 'all', status: 'active', sort: 'recent' };
        this.level = 'all';
        // Until someone picks a server, the list follows the top entry.
        this.selected = null;
        this.focus = 'list';
        this.mode = null;
        this.scroll = 0;
        this.top = 0;
        this.notice = null;
    }

    #timer = null;
    #listeners = [];
    /** The filtered list, kept until a server or a filter changes. */
    #list = null;

    open() {
        this.screen.open({ onKey: key => this.press(key), onResize: () => this.render() });
        for (const event of ['server', 'removed', 'mention', 'log', 'source', 'row', 'settings']) {
            const listener = () => {
                if (event === 'server' || event === 'removed') this.#list = null;
                this.#schedule();
            };
            this.engine.on(event, listener);
            this.#listeners.push([event, listener]);
        }
        this.render();
    }

    close() {
        clearTimeout(this.#timer);
        for (const [event, listener] of this.#listeners) this.engine.off(event, listener);
        this.#listeners = [];
        this.screen.close();
    }

    #schedule() { this.#timer ??= setTimeout(() => { this.#timer = null; this.render(); }, FRAME_MS); }

    say(text) { this.notice = { text, until: Date.now() + NOTICE_MS }; }

    // ── Input ────────────────────────────────────────────────────────────

    press(key) {
        if (key.ctrl && key.name === 'c') { this.onQuit(); return; }
        try {
            if (this.mode === 'search') this.#pressSearch(key);
            else if (this.mode === 'help') this.mode = null;
            else this.#pressCommand(key);
        } catch (error) { this.say(error.message); }
        this.#list = null;
        this.render();
    }

    #pressSearch({ char, name, ctrl }) {
        const { filters } = this;
        if (name === 'return') this.mode = null;
        else if (name === 'escape') { filters.search = ''; this.mode = null; }
        else if (name === 'backspace') filters.search = [...filters.search].slice(0, -1).join('');
        else if (ctrl && name === 'u') filters.search = '';
        else if (!ctrl && char && char >= ' ' && char !== '\x7f') filters.search += char;
        this.selected = null;
    }

    #pressCommand({ char, name, ctrl, shift }) {
        const isDetail = this.focus === 'detail';
        const move = { up: -1, k: -1, down: 1, j: 1, pageup: -10, pagedown: 10 }[name];
        if (move) { if (isDetail || this.view !== 'servers') this.scroll = Math.max(0, this.scroll + (this.view === 'servers' ? move : -move)); else this.#move(move); return; }
        if (name === 'tab') { this.#show(VIEWS[(VIEWS.indexOf(this.view) + (shift ? 2 : 1)) % 3]); return; }
        if (name === 'escape') {
            if (isDetail) { this.focus = 'list'; this.scroll = 0; }
            else if (this.view !== 'servers') this.#show('servers');
            else if (this.filters.search) this.filters.search = '';
            else this.selected = null;
            return;
        }
        if (char === '?' || name === 'h') { this.mode = 'help'; return; }
        const always = {
            q: () => this.onQuit(),
            s: () => this.#toggleAll(),
            1: () => this.#toggle('twitch'),
            2: () => this.#toggle('kick'),
            r: () => this.#scanNow(),
            w: () => { if (!this.consoleUrl) throw new Error('The web console is off'); this.openBrowser(this.consoleUrl); this.say(`Opened ${this.consoleUrl}`); },
            e: () => this.#export(ctrl ? 'csv' : 'json'),
        };
        const inLog = { v: () => { this.level = LEVELS[(LEVELS.indexOf(this.level) + 1) % LEVELS.length]; this.scroll = 0; } };
        const inServers = {
            return: () => { if (this.current) { this.selected = this.current.address; this.focus = isDetail ? 'list' : 'detail'; this.scroll = 0; this.#markRead(); } },
            v: () => this.#cycle('source'), t: () => this.#cycle('status'), o: () => this.#cycle('sort'),
            f: () => this.#change(server => { const { favorite } = this.engine.updateServer(server.address, { favorite: !server.favorite }); return favorite ? 'Added to favorites' : 'Removed from favorites'; }),
            a: () => this.#change(server => { this.#move(1); const { archived } = this.engine.updateServer(server.address, { archived: !server.archived, unread: false }); return archived ? 'Archived. T shows the archive' : 'Restored'; }),
            c: () => this.#change(server => { this.screen.copy(server.address); return `Copied ${server.address}`; }),
            l: () => this.#change(server => { const url = sightingUrl(server.sightings[0]); this.openBrowser(url); return `Opened ${url}`; }),
            g: () => this.#change(server => { this.#checkServer(server.address); return `Asking ${server.address}…`; }),
        };
        if (char === '/') { this.#show('servers'); this.focus = 'list'; this.mode = 'search'; return; }
        const context = this.view === 'servers' ? inServers : this.view === 'log' ? inLog : {};
        (context[name] ?? always[name] ?? always[char])?.();
    }

    #show(view) { this.view = view; this.focus = 'list'; this.scroll = 0; }

    #cycle(field) {
        this.filters[field] = nextFilter(field, this.filters[field]);
        this.selected = null;
        this.top = 0;
    }

    get servers() { return this.#list ??= this.engine.ledger.query(this.filters); }
    get current() { const { servers } = this; return servers.find(server => server.address === this.selected) ?? servers[0]; }

    #move(step) {
        const { servers } = this;
        if (!servers.length) return;
        const index = servers.findIndex(server => server.address === this.selected);
        this.selected = servers[Math.max(0, Math.min(servers.length - 1, Math.max(0, index) + step))].address;
        this.#markRead();
    }

    #markRead() { if (this.current?.unread) this.engine.updateServer(this.current.address, { unread: false }); }

    #change(action) {
        const { current } = this;
        if (!current) throw new Error('There is no server to do that with');
        this.selected = current.address;
        this.say(action(current));
    }

    async #checkServer(address) {
        const server = await this.engine.checkServer(address);
        if (server) this.say(`${address}: ${describeStatus(server.status)}`);
        this.render();
    }

    #isRunning(name) { return this.engine.sources[name].status.state === 'running'; }

    #toggle(name) {
        const running = this.#isRunning(name);
        this.engine.control(name, running ? 'stop' : 'start');
        this.say(running ? `Stopped ${SOURCE_NAMES[name]}` : `Listening to ${SOURCE_NAMES[name]}`);
    }

    #toggleAll() {
        const names = Object.keys(this.engine.sources);
        const running = names.some(name => this.#isRunning(name));
        for (const name of names) this.engine.control(name, running ? 'stop' : 'start');
        this.say(running ? 'Stopped everything' : 'Listening to everything');
    }

    #scanNow() {
        const names = Object.keys(this.engine.sources).filter(name => this.#isRunning(name));
        if (!names.length) throw new Error('Press S to start listening first');
        for (const name of names) this.engine.control(name, 'scan');
        this.say('Scanning again');
    }

    #export(format) {
        const { servers } = this;
        const file = path.join(this.exportDir, `servers-${new Date().toISOString().slice(0, 19).replaceAll(':', '-')}.${format}`);
        fs.mkdirSync(this.exportDir, { recursive: true });
        fs.writeFileSync(file, format === 'csv' ? toCsv(servers) : toJson(servers));
        this.say(`Saved ${plural(servers.length, 'server')} to ${file}`);
    }

    // ── Drawing ──────────────────────────────────────────────────────────

    render() {
        const { screen } = this;
        const { width, height } = screen;
        screen.fill(0, 0, width, height, COLORS.ground);
        const sources = this.#drawHeader();
        const waterfall = height < 20 ? 0 : Math.min(9, Math.floor(height * 0.2));
        this.#drawWaterfall(sources + 1, waterfall);
        const top = sources + 1 + waterfall;
        this.#drawTabs(top);
        const area = { y: top + 1, height: height - top - 2 };
        if (this.view === 'servers') this.#drawServers(area);
        else this.#drawFeed(area);
        this.#drawFooter(height - 1);
        if (this.mode === 'help') this.#drawHelp();
        screen.flush();
    }

    #drawHeader() {
        const { screen, engine } = this;
        const total = engine.ledger.servers.size;
        const { unread } = engine.ledger;
        const count = `${plural(total, 'server')}${unread ? `, ${unread} new` : ''}`;
        const countX = screen.width - textWidth(count) - 1;
        const x = screen.text(1, 0, 'ChatScraperUltimate', { fg: COLORS.text, bold: true });
        if (engine.demo) screen.text(x + 2, 0, 'DEMO, invented data', { fg: COLORS.signal, max: countX - x - 4 });
        if (countX > x) screen.text(countX, 0, count, { fg: COLORS.muted });

        const names = Object.keys(engine.sources);
        names.forEach((name, i) => {
            const status = engine.sourceStatus(name);
            const y = i + 1;
            const color = status.state === 'stopped' ? COLORS.faint : status.error ? COLORS.bad : COLORS[name];
            screen.text(1, y, status.state === 'stopped' ? '○' : '●', { fg: color });
            screen.text(3, y, SOURCE_NAMES[name], { fg: COLORS.text });
            const totals = screen.width >= 90 ? `${plural(status.channels, 'stream')}, ${status.read.toLocaleString('en-US')} read` : '';
            screen.text(screen.width - textWidth(totals) - 1, y, totals, { fg: COLORS.faint });
            screen.text(10, y, describeSource(status), { fg: status.error ? COLORS.bad : COLORS.muted, max: screen.width - 12 - textWidth(totals) });
        });
        return names.length;
    }

    /** Time runs down, channels run across. Every cell holds two moments. */
    #drawWaterfall(y, height) {
        if (!height) return;
        const { screen, engine } = this;
        const { width } = screen;
        const rows = engine.activity.history;
        const slots = Array.from({ length: height * 2 }, () => new Float32Array(BINS));
        const labels = [];
        for (let age = 0; age < Math.min(rows.length, height * 2 * ROW_SECONDS); age++) {
            const row = rows[rows.length - 1 - age];
            const slot = Math.floor(age / ROW_SECONDS);
            decodeLevels(row.levels).forEach((level, bin) => { slots[slot][bin] = Math.max(slots[slot][bin], intensity(level)); });
            for (const [bin, address] of row.hits) labels.push({ slot, bin, address });
        }
        const strongest = (slot, x) => {
            const from = Math.floor(x * BINS / width);
            const to = Math.max(from + 1, Math.floor((x + 1) * BINS / width));
            let level = 0;
            for (let bin = from; bin < to; bin++) level = Math.max(level, slots[slot][bin]);
            return heat(from < BINS_PER_SOURCE ? 'twitch' : 'kick', level);
        };
        for (let line = 0; line < height; line++) {
            for (let x = 0; x < width; x++) screen.pixels(x, y + line, strongest(line * 2, x), strongest(line * 2 + 1, x));
        }
        const taken = Array.from({ length: height }, () => []);
        for (const { slot, bin, address } of labels) {
            const line = Math.floor(slot / 2);
            const x = Math.floor(bin * width / BINS);
            const [name] = splitAddress(address);
            const length = textWidth(name) + 2;
            const start = x + length < width ? x : x - length + 1;
            if (start < 0 || taken[line].some(([from, to]) => start <= to && start + length >= from)) continue;
            taken[line].push([start, start + length]);
            const marker = { fg: COLORS.ground, bg: COLORS.text, bold: true };
            screen.text(start, y + line, start === x ? `◆ ${name}` : `${name} ◆`, marker);
        }
    }

    #drawTabs(y) {
        const { screen, engine } = this;
        screen.fill(0, y, screen.width, 1, COLORS.panel);
        const counts = { servers: this.servers.length, mentions: engine.mentions.length, log: null };
        let x = 1;
        for (const view of VIEWS) {
            const active = view === this.view;
            const label = `${view[0].toUpperCase()}${view.slice(1)}${counts[view] === null ? '' : ` ${counts[view]}`}`;
            x = screen.text(x, y, ` ${label} `, active ? { fg: COLORS.ground, bg: COLORS.glow, bold: true } : { fg: COLORS.muted }) + 1;
        }
        const { source, status, sort, search } = this.filters;
        const text = this.view === 'log' ? (this.level === 'all' ? 'Everything' : `Only ${this.level}`)
            : this.view === 'mentions' ? 'Keywords without an address'
                : [source !== 'all' && SOURCE_NAMES[source], status !== 'active' && status[0].toUpperCase() + status.slice(1), SORT_NAMES[sort]].filter(Boolean).join(', ');
        if (this.mode === 'search' || (search && this.view === 'servers')) {
            x = screen.text(x + 1, y, 'Search: ', { fg: COLORS.glow });
            x = screen.text(x, y, search, { fg: COLORS.text, max: Math.max(1, screen.width - x - 2) });
            if (this.mode === 'search') screen.text(x, y, ' ', { fg: COLORS.ground, bg: COLORS.glow });
        } else if (x + textWidth(text) + 1 < screen.width) {
            screen.text(screen.width - textWidth(text) - 1, y, text, { fg: COLORS.muted });
        }
    }

    #drawServers({ y, height }) {
        const { screen, servers } = this;
        const { width } = screen;
        const isWide = width >= 100;
        const listWidth = isWide ? Math.floor(width * 0.5) : width;
        if (isWide || this.focus === 'list') this.#drawList({ x: 0, y, width: listWidth, height }, servers);
        if (isWide) for (let row = 0; row < height; row++) screen.text(listWidth, y + row, '│', { fg: COLORS.line });
        if (isWide) this.#drawDetail({ x: listWidth + 2, y, width: width - listWidth - 3, height });
        else if (this.focus === 'detail') this.#drawDetail({ x: 1, y, width: width - 2, height });
    }

    #drawList({ x, y, width, height }, servers) {
        const { screen } = this;
        if (!servers.length) { this.#drawEmptyList({ x: x + 2, y: y + 1, width: width - 4 }); return; }
        const index = Math.max(0, servers.findIndex(server => server.address === this.selected));
        this.top = Math.max(0, Math.min(this.top, servers.length - height, index));
        if (index >= this.top + height) this.top = index - height + 1;
        servers.slice(this.top, this.top + height).forEach((server, i) => {
            const row = y + i;
            const isCurrent = this.top + i === index;
            if (isCurrent) {
                screen.fill(x, row, width, 1, this.focus === 'list' ? COLORS.select : COLORS.panel);
                screen.text(x, row, '▌', { fg: COLORS.glow });
            }
            if (server.unread) screen.text(x + 1, row, '●', { fg: COLORS.glow });
            const right = `${`${server.count}×`.padStart(5)} ${ago(server.lastSeen).padStart(4)} `;
            const rightX = x + width - textWidth(right);
            screen.text(rightX, row, right, { fg: COLORS.muted });
            const sources = sourcesOf(server);
            const sourceX = rightX - 12;
            let cursor = sourceX;
            for (const source of sources) cursor = screen.text(cursor, row, SOURCE_NAMES[source], { fg: COLORS[source] }) + 1;
            const [name, domain] = splitAddress(server.address);
            const space = sourceX - x - 4;
            const end = screen.text(x + 3, row, `${server.favorite ? '★ ' : ''}${name}`, { fg: COLORS.text, bold: server.unread || isCurrent, max: space });
            screen.text(end, row, domain, { fg: COLORS.faint, max: space - (end - x - 3) });
        });
    }

    #drawEmptyList({ x, y, width }) {
        const running = Object.keys(this.engine.sources).some(name => this.#isRunning(name));
        const filtered = this.filters.search || this.filters.source !== 'all' || this.filters.status !== 'active';
        const text = filtered ? 'No server matches. Esc clears the search, V and T change the filters.'
            : running ? 'Listening. Servers appear here as soon as someone mentions an address.'
                : 'Press S to start listening. Servers appear here as soon as someone mentions an address.';
        wrap(text, width).forEach((line, i) => this.screen.text(x, y + i, line, { fg: COLORS.muted }));
    }

    #detailLines(server, width) {
        const plainLine = (text, fg, more) => wrap(text, width).map(line => ({ text: line, fg, ...more }));
        const flags = [server.favorite && '★ Favorite', server.archived && 'Archived'].filter(Boolean).join(', ');
        const lines = [
            ...plainLine(server.address, COLORS.glow, { bold: true }),
            ...plainLine(describeStatus(server.status), server.status?.state === 'online' ? COLORS.kick : COLORS.muted),
            ...(server.status?.motd ? plainLine(`“${server.status.motd}”`, COLORS.text) : []),
            ...plainLine(`Mentioned ${plural(server.count, 'time')}, first ${new Date(server.firstSeen).toLocaleString()}`, COLORS.muted),
            ...(flags ? plainLine(flags, COLORS.muted) : []),
        ];
        for (const sighting of server.sightings) {
            const about = [PLACES[sighting.place], sighting.viewers !== null && plural(sighting.viewers, 'viewer'), `${ago(sighting.at)}${ago(sighting.at) === 'now' ? '' : ' ago'}`, sighting.times > 1 && `${sighting.times} times`].filter(Boolean).join(', ');
            lines.push({ text: '' }, { text: sighting.channel, fg: COLORS[sighting.source], bold: true, tail: about });
            lines.push(...plainLine(sighting.text, COLORS.text));
            if (sighting.rebuilt) lines.push(...plainLine('The address was spelled out, so this is a best guess', COLORS.faint));
            lines.push({ text: sightingUrl(sighting).replace('https://', ''), fg: COLORS.faint });
        }
        return lines;
    }

    #drawDetail({ x, y, width, height }) {
        const server = this.current;
        if (!server) return;
        const lines = this.#detailLines(server, width);
        const isFocused = this.focus === 'detail';
        const offset = isFocused ? this.scroll = Math.min(this.scroll, Math.max(0, lines.length - height)) : 0;
        lines.slice(offset, offset + height).forEach((line, i) => {
            const end = this.screen.text(x, y + i, line.text, { fg: line.fg ?? COLORS.text, bold: line.bold, max: width });
            if (line.tail) this.screen.text(end + 1, y + i, line.tail, { fg: COLORS.muted, max: x + width - end - 1 });
        });
        if (lines.length > offset + height) this.screen.text(x + width - 1, y + height - 1, '↓', { fg: COLORS.glow });
    }

    /** Mentions and log: newest at the bottom, arrows scroll back. */
    #drawFeed({ y, height }) {
        const { screen, engine } = this;
        const width = screen.width - 2;
        const lines = this.view === 'log'
            ? engine.logs.filter(entry => this.level === 'all' || entry.level === this.level).map(entry => ({
                time: entry.time, name: entry.source === 'app' ? 'App' : SOURCE_NAMES[entry.source], color: COLORS[entry.source] ?? COLORS.glow,
                text: entry.message, fg: { warn: COLORS.signal, error: COLORS.bad }[entry.level] ?? COLORS.text,
            }))
            : engine.mentions.map(mention => ({ time: mention.at, name: mention.channel, color: COLORS[mention.source], text: mention.text, fg: COLORS.text }));
        if (!lines.length) {
            screen.text(2, y + 1, this.view === 'log' ? 'Nothing logged yet.' : `Messages with ${engine.settings.get('listen.keywords').join(' or ')} but no address appear here.`, { fg: COLORS.muted });
            return;
        }
        this.scroll = Math.min(this.scroll, Math.max(0, lines.length - height));
        const end = lines.length - this.scroll;
        lines.slice(Math.max(0, end - height), end).forEach((line, i) => {
            let x = screen.text(1, y + i, new Date(line.time).toTimeString().slice(0, 5), { fg: COLORS.faint });
            x = screen.text(x + 1, y + i, fit(line.name, 18), { fg: line.color });
            screen.text(Math.max(x + 1, this.view === 'log' ? 14 : 26), y + i, line.text, { fg: line.fg, max: width - (this.view === 'log' ? 13 : 25) });
        });
    }

    #drawFooter(y) {
        const { screen } = this;
        if (this.notice && this.notice.until > Date.now()) {
            screen.text(1, y, this.notice.text, { fg: COLORS.signal, max: screen.width - 2 });
            return;
        }
        const running = Object.keys(this.engine.sources).some(name => this.#isRunning(name));
        const hints = this.mode === 'search' ? [['Enter', 'Keep'], ['Esc', 'Clear']]
            : this.focus === 'detail' ? [['↑↓', 'Scroll'], ['Esc', 'Back'], ['C', 'Copy'], ['G', 'Online?'], ['L', 'Open stream']]
                : this.view !== 'servers' ? [['↑↓', 'Scroll'], ['Tab', 'Next view'], ...(this.view === 'log' ? [['V', 'Level']] : []), ['?', 'Help']]
                    : [['?', 'Help'], ['S', running ? 'Stop' : 'Start'], ['/', 'Search'], ['Enter', 'Read'], ['C', 'Copy'], ['G', 'Online?'], ['F', 'Favorite'], ['A', 'Archive'], ['V T O', 'Filter'], ['W', 'Web console'], ['Q', 'Quit']];
        let x = 1;
        for (const [key, label] of hints) {
            if (x + textWidth(key) + textWidth(label) + 2 > screen.width) break;
            x = screen.text(x, y, key, { fg: COLORS.glow, bold: true }) + 1;
            x = screen.text(x, y, label, { fg: COLORS.muted }) + 2;
        }
    }

    #drawHelp() {
        const { screen } = this;
        const lines = HELP.flatMap(([title, keys], i) => [...(i ? [null] : []), { title }, ...keys.map(([key, label]) => ({ key, label }))]);
        const width = Math.min(screen.width, 62);
        const height = Math.min(screen.height, lines.length + 2);
        const x = Math.floor((screen.width - width) / 2);
        const y = Math.floor((screen.height - height) / 2);
        // On short screens drop the blank lines before dropping any shortcut.
        const shown = lines.length + 2 > screen.height ? lines.filter(Boolean) : lines;
        screen.fill(x, y, width, height, COLORS.line);
        shown.slice(0, height - (shown === lines ? 2 : 0)).forEach((line, i) => {
            const row = y + i + (shown === lines ? 1 : 0);
            if (line?.title) screen.text(x + 2, row, line.title, { fg: COLORS.glow, bold: true });
            else if (line) {
                screen.text(x + 2, row, line.key, { fg: COLORS.text, bold: true });
                screen.text(x + 14, row, line.label, { fg: COLORS.text, max: width - 15 });
            }
        });
    }
}
