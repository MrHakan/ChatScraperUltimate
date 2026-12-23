import { setTimeout as delay } from 'node:timers/promises';
import { HttpError, forEachLimit, isTemporary, requestJson } from '../net.js';
import { Source } from './source.js';

const API = 'https://web.kick.com/api/v1';
// About eight chats per second.
const PARALLEL = 3;
const PAUSE = 300;
// Kick refuses in bursts and does not say for how long.
const COOLDOWN = 3000;
const ATTEMPTS = 5;
const MAX_PAGES = 100;

/** Kick: stream titles, pinned messages and the recent history of every chat. */
export class KickSource extends Source {
    constructor({ settings, log, request = requestJson, pause = PAUSE, cooldown = COOLDOWN }) {
        super('kick', { log });
        Object.assign(this, { settings, request, pause, cooldown });
    }

    #quietUntil = 0;

    get scanMinutes() { return this.settings.get('kick.scanMinutes'); }

    /** After a refusal every request waits, not only the one that was refused. */
    async #get(path, signal) {
        for (let attempt = 1; ; attempt++) {
            while (this.#quietUntil > Date.now()) await delay(this.#quietUntil - Date.now(), undefined, { signal });
            try {
                return await this.request(`${API}${path}`, { headers: { Accept: 'application/json' } }, { signal, retries: 0 });
            } catch (error) {
                if (signal.aborted || !isTemporary(error) || attempt === ATTEMPTS) throw error;
                this.#quietUntil = Math.max(this.#quietUntil, Date.now() + this.cooldown * 2 ** (attempt - 1));
            }
        }
    }

    async scan(signal) {
        this.set({ phase: 'Finding streams' });
        const maxViewers = this.settings.get('kick.maxViewers') ?? Infinity;
        const streams = (await this.#listStreams(signal)).filter(stream => stream.viewers <= maxViewers);
        this.set({ channels: streams.length });
        this.emit('channels', streams.map(stream => stream.channel));
        for (const { id, channel, title, viewers } of streams) this.say({ channel, place: 'title', id: `title:${id}:${title}`, text: title, viewers });

        let done = 0;
        let failed = 0;
        let reason;
        await forEachLimit(streams, PARALLEL, async stream => {
            try {
                await this.#readChat(stream, signal);
            } catch (error) {
                signal.throwIfAborted();
                failed++;
                reason = error.message;
            }
            if (++done % 10 === 0 || done === streams.length) this.set({ phase: `Reading chats, ${done} of ${streams.length} done` });
            await delay(this.pause, undefined, { signal });
        });
        if (failed) this.log('warn', `Could not read ${failed} of ${streams.length} chats: ${reason}`);
        if (failed && failed === streams.length) throw new Error('Kick refused every chat');
        this.log('info', `Checked ${streams.length} streams`);
    }

    async #listStreams(signal) {
        const streams = new Map();
        let cursor = '';
        for (let page = 0; page < MAX_PAGES; page++) {
            let answer;
            try {
                answer = await this.#get(`/livestreams?limit=100&sort=viewer_count_asc&category_id=${this.settings.get('kick.categoryId')}${cursor && `&after=${encodeURIComponent(cursor)}`}`, signal);
            } catch (error) {
                throw error instanceof HttpError && error.status === 403 ? new Error('Kick blocked the request (HTTP 403)') : error;
            }
            const listed = answer?.data?.livestreams;
            if (!Array.isArray(listed)) throw new Error('Kick sent an answer in an unknown format');
            for (const s of listed) {
                const channel = s.channel?.slug ?? s.channel?.username;
                if (s.channel?.id && channel) streams.set(s.channel.id, { id: s.id, chatId: s.channel.id, channel, title: s.title ?? '', viewers: s.viewer_count ?? 0 });
            }
            const next = answer.data.pagination?.next_cursor;
            if (!next || next === cursor || !listed.length) break;
            cursor = next;
        }
        return [...streams.values()];
    }

    async #readChat({ chatId, channel, viewers }, signal) {
        const answer = await this.#get(`/chat/${chatId}/history`, signal);
        for (const message of answer?.data?.messages ?? []) {
            if (message.id && message.content) this.say({ channel, place: 'chat', id: message.id, at: message.created_at, text: message.content, viewers });
        }
        const pinned = answer?.data?.pinned_message?.message;
        if (pinned?.content) this.say({ channel, place: 'pinned', id: `pinned:${pinned.id ?? pinned.content}`, text: pinned.content, viewers });
    }
}
