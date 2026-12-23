import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { readJson, writeFileAtomic } from './files.js';
import { queryServers, sourcesOf } from './shared/query.js';
import { PLACES, plain, sightingUrl } from './shared/text.js';

const VERSION = 2;
const MAX_SIGHTINGS = 20;
const MAX_SEEN = 400;
const SAVE_DELAY = 1000;

const shortId = id => createHash('sha1').update(id).digest('base64url').slice(0, 10);

/** Message times come from outside: reject nonsense and never accept the future. */
function timestamp(value, now) {
    const time = new Date(value ?? now).getTime();
    return new Date(Number.isFinite(time) ? Math.min(time, now) : now).toISOString();
}

/**
 * Version 1 counted every reread of a cached message as another sighting, so its
 * totals mean nothing. The distinct sightings it kept are the only honest count.
 */
function upgradeRecord(old) {
    const places = { TITLE: 'title', PINNED: 'pinned', VOD: 'replay' };
    const sightings = old.sightings.map(s => ({
        source: s.source, channel: s.streamer, place: places[s.location] ?? 'chat', text: s.message,
        at: s.lastSeen ?? old.lastSeen, times: 1, viewers: s.viewers ?? null, vodId: s.vodId ?? null, offset: s.offset ?? null,
    }));
    return { ...old, foundAt: old.firstSeen, count: sightings.length, unread: false, sightings, seen: [] };
}

function isRecord(r) {
    return typeof r?.address === 'string' && Array.isArray(r.sightings) && r.sightings.length > 0
        && [r.firstSeen, r.lastSeen, r.foundAt].every(time => Number.isFinite(Date.parse(time)))
        && r.sightings.every(s => ['twitch', 'kick'].includes(s?.source) && PLACES[s.place] && typeof s.channel === 'string' && typeof s.text === 'string');
}

/**
 * Every server ever found, with the messages that mentioned it.
 *
 * Emits `server` ({ server, isNew }) on every change and `removed` ([address])
 * when the oldest entries make room for new ones. Without a `file` everything
 * stays in memory.
 */
export class Ledger extends EventEmitter {
    constructor({ file, maxServers = 2000, log = () => {} }) {
        super();
        this.file = file;
        this.maxServers = maxServers;
        this.log = log;
        this.servers = new Map();
    }

    #timer = null;

    load() {
        if (!this.file) return;
        let saved;
        try {
            saved = readJson(this.file);
            if (saved === undefined) return;
            if (![1, VERSION].includes(saved?.version) || !Array.isArray(saved.records)) throw new Error('not a history file this version understands');
        } catch (error) {
            const backup = `${this.file}.corrupt-${Date.now()}`;
            fs.copyFileSync(this.file, backup);
            this.log('warn', `Could not read the server history (${error.message}). Kept it as ${backup} and started a new one`);
            return;
        }
        let records = saved.records;
        if (saved.version === 1) {
            fs.copyFileSync(this.file, this.file.replace(/(\.json)?$/, '.v1.json'));
            records = records.filter(r => Array.isArray(r?.sightings)).map(upgradeRecord);
            this.log('info', `Upgraded ${records.length} servers from the previous version`);
        }
        for (const record of records.filter(isRecord).slice(-this.maxServers)) this.servers.set(record.address, record);
    }

    /**
     * Stores one mention of an address. The same message read twice, live and
     * again in the replay, or on every scan, counts once.
     */
    record({ address, rebuilt = false, source, channel, place, text, id, at, viewers = null, vodId = null, offset = null }, now = Date.now()) {
        const time = timestamp(at, now);
        const key = shortId(`${source}:${id}`);
        let server = this.servers.get(address);
        const isNew = !server;
        if (isNew) {
            server = { address, firstSeen: time, lastSeen: time, foundAt: new Date(now).toISOString(), count: 0, favorite: false, archived: false, unread: true, status: null, sightings: [], seen: [] };
        }

        if (server.seen.includes(key)) {
            if (!this.#refresh(server, { key, place, time, viewers, vodId, offset })) return null;
        } else {
            server.seen.push(key);
            if (server.seen.length > MAX_SEEN) server.seen.shift();
            server.count++;
            if (time < server.firstSeen) server.firstSeen = time;
            this.#addSighting(server, { source, channel: plain(channel).slice(0, 100), place, text: plain(text).slice(0, 500), at: time, times: 1, viewers, vodId, offset, rebuilt, key });
        }
        if (time > server.lastSeen) server.lastSeen = time;

        // Reinserting keeps the map in order of latest activity.
        this.servers.delete(address);
        this.servers.set(address, server);
        this.#trim();
        this.#changed(server, isNew);
        return { server, isNew };
    }

    /** A message we already counted: still useful if it says something new. */
    #refresh(server, { key, place, time, viewers, vodId, offset }) {
        const sighting = server.sightings.find(s => s.key === key);
        if (!sighting) return false;
        if (vodId && !sighting.vodId) {
            Object.assign(sighting, { vodId, offset });
            return true;
        }
        if ((place === 'title' || place === 'pinned') && time > sighting.at) {
            Object.assign(sighting, { at: time, viewers });
            return true;
        }
        return false;
    }

    #addSighting(server, sighting) {
        const repeat = server.sightings.findIndex(s => s.source === sighting.source && s.channel === sighting.channel && s.place === sighting.place && s.text === sighting.text);
        if (repeat >= 0) {
            const [previous] = server.sightings.splice(repeat, 1);
            sighting.times = previous.times + 1;
            if (previous.at > sighting.at) sighting = { ...previous, times: sighting.times };
        }
        server.sightings.push(sighting);
        server.sightings.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
        server.sightings.length = Math.min(server.sightings.length, MAX_SIGHTINGS);
    }

    /** Changes the parts of a record that belong to the user. */
    update(address, changes) {
        const server = this.servers.get(address);
        if (!server) return null;
        for (const field of ['favorite', 'archived', 'unread']) {
            if (typeof changes[field] === 'boolean') server[field] = changes[field];
        }
        if (changes.status) server.status = changes.status;
        this.#changed(server, false);
        return server;
    }

    query(filters) { return queryServers(this.servers.values(), filters); }

    get unread() {
        let count = 0;
        for (const server of this.servers.values()) if (server.unread && !server.archived) count++;
        return count;
    }

    /** Makes room by dropping the least recently mentioned, favorites last. */
    #trim() {
        const excess = this.servers.size - this.maxServers;
        if (excess <= 0) return;
        const removed = [...this.servers.values()].sort((a, b) => a.favorite - b.favorite || (a.lastSeen < b.lastSeen ? -1 : 1)).slice(0, excess).map(s => s.address);
        for (const address of removed) this.servers.delete(address);
        this.emit('removed', removed);
    }

    #changed(server, isNew) {
        this.emit('server', { server, isNew });
        if (!this.file) return;
        this.#timer ??= setTimeout(() => {
            try { this.save(); } catch (error) { this.log('error', `Could not save the server history: ${error.message}`); }
        }, SAVE_DELAY).unref();
    }

    save() {
        clearTimeout(this.#timer);
        this.#timer = null;
        const records = [...this.servers.values()].map(record => JSON.stringify(record));
        writeFileAtomic(this.file, `{"version":${VERSION},"records":[\n${records.join(',\n')}\n]}\n`);
    }

    /** Saves only when something is waiting to be written. */
    close() { if (this.#timer) this.save(); }
}

/** A record without internal bookkeeping. */
export function publicServer({ seen, sightings, ...server }) {
    return { ...server, sightings: sightings.map(({ key, ...sighting }) => sighting) };
}

export function toJson(servers) {
    return `${JSON.stringify({ exportedAt: new Date().toISOString(), servers: servers.map(publicServer) }, null, 2)}\n`;
}

/** Quotes every field and defuses the prefixes spreadsheets run as formulas. */
export function toCsv(servers) {
    const cell = value => {
        const text = String(value ?? '');
        return `"${(/^[=+@\-\t\r]/.test(text) ? `'${text}` : text).replaceAll('"', '""')}"`;
    };
    const rows = servers.map(s => [
        s.address, s.favorite, s.archived, s.count, sourcesOf(s).join(';'), [...new Set(s.sightings.map(x => x.channel))].join(';'),
        s.firstSeen, s.lastSeen, s.status?.state, s.sightings[0].text, sightingUrl(s.sightings[0]),
    ]);
    return [['address', 'favorite', 'archived', 'mentions', 'sources', 'channels', 'first_mentioned', 'last_mentioned', 'status', 'latest_message', 'latest_link'], ...rows]
        .map(row => row.map(cell).join(',')).join('\n') + '\n';
}
