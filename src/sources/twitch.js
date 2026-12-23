import path from 'node:path';
import { readJson, writeFileAtomic } from '../files.js';
import { REPLAY_BATCH, TwitchApi } from './twitch-api.js';
import { TwitchChat } from './twitch-chat.js';
import { Source } from './source.js';

const RETRIES_PER_REPLAY = 3;
const FORGET_AFTER = 14 * 86_400_000;

/**
 * Twitch: stream titles, live chat, and the chat of recent replays.
 *
 * Replays remember the offset read so far, so each round only fetches what was
 * said since the last one and nobody's chat log is stored on disk.
 */
export class TwitchSource extends Source {
    constructor({ settings, dataDir, detectorKey, log, api, chat }) {
        super('twitch', { log });
        this.settings = settings;
        this.detectorKey = detectorKey;
        this.progressFile = path.join(dataDir, 'twitch-replays.json');
        this.api = api ?? new TwitchApi({
            log: this.log,
            credentials: () => {
                const { twitchClientId: id, twitchClientSecret: secret } = settings.secrets;
                return id && secret ? { id, secret } : null;
            },
        });
        this.chat = chat ?? new TwitchChat({ log: this.log });
        this.chat.on('message', ({ channel, id, at, text }) => this.say({ channel, place: 'chat', id, at, text, viewers: this.#viewers.get(channel) ?? null }));
        this.chat.on('status', ({ joined, wanted }) => this.set({ liveChats: joined, liveTarget: wanted }));
    }

    #viewers = new Map();
    #progress = null;

    get scanMinutes() { return this.settings.get('twitch.scanMinutes'); }

    async scan(signal) {
        this.set({ phase: 'Finding streams' });
        const maxViewers = this.settings.get('twitch.maxViewers') ?? Infinity;
        const listed = await this.api.listStreams({ languages: this.settings.get('twitch.languages') }, signal);
        signal.throwIfAborted();
        const streams = listed.filter(stream => stream.viewers <= maxViewers).sort((a, b) => b.viewers - a.viewers);
        this.#viewers = new Map(streams.map(stream => [stream.channel, stream.viewers]));
        this.set({ channels: streams.length });
        this.emit('channels', streams.map(stream => stream.channel));
        for (const { id, channel, title, viewers } of streams) this.say({ channel, place: 'title', id: `title:${id}:${title}`, text: title, viewers });

        this.chat.tune(streams.slice(0, this.settings.get('twitch.liveChats')).map(stream => stream.channel));

        this.log('info', `Found ${streams.length} matching streams of ${listed.length} live`);

        const perChannel = this.settings.get('twitch.replays');
        if (!perChannel) return undefined;
        this.set({ phase: 'Looking for replays' });
        const replays = await this.api.listReplays(streams.map(stream => stream.channel), perChannel, signal);
        const left = await this.#readReplays(replays, signal);
        if (left) this.log('info', `${left} of ${replays.length} replays have more to read. Continuing after a fresh look at the streams`);
        return { again: left > 0 };
    }

    /**
     * Takes turns, one page per replay, so a ten hour recording cannot hold up
     * the short ones. Stops when it is time to look for new streams and returns
     * how many replays are unfinished; they continue from there next round.
     */
    async #readReplays(replays, signal) {
        const progress = this.#loadProgress();
        const deadline = Date.now() + this.scanMinutes * 60_000;
        const lastRead = ({ vodId }) => progress.replays[vodId]?.[1] ?? 0;
        let waiting = replays.toSorted((a, b) => lastRead(a) - lastRead(b))
            .map(({ vodId, channel }) => ({ vodId, channel, offset: progress.replays[vodId]?.[0] ?? 0, stuck: 0, retries: 0 }));
        const total = waiting.length;
        const problems = new Map();
        const giveUp = reason => { problems.set(reason, (problems.get(reason) ?? 0) + 1); return false; };
        try {
            while (waiting.length) {
                this.set({ phase: `Reading replays, ${total - waiting.length} of ${total} up to date` });
                const batch = waiting.slice(0, REPLAY_BATCH);
                const answers = await this.api.readReplays(batch, signal);
                signal.throwIfAborted();
                const unfinished = batch.filter((replay, i) => {
                    const answer = answers[i];
                    if (answer.failed) return giveUp(answer.failed);
                    if (answer.retry) return ++replay.retries <= RETRIES_PER_REPLAY || giveUp('Twitch did not answer in full');
                    const hasMore = this.#advance(replay, answer);
                    progress.replays[replay.vodId] = [replay.offset, Date.now()];
                    return hasMore;
                });
                waiting = [...waiting.slice(REPLAY_BATCH), ...unfinished];
                if (Date.now() >= deadline) break;
            }
        } finally {
            this.#saveProgress();
        }
        const skipped = [...problems.values()].reduce((sum, count) => sum + count, 0);
        for (const [reason, count] of problems) this.log('warn', `Skipped ${count} of ${total} replays until the next scan: ${reason}`);
        if (total && skipped === total) throw new Error('Twitch refused every replay chat');
        return waiting.length;
    }

    /** Reports one page and moves on. False when there is nothing more to read. */
    #advance(replay, { messages, more }) {
        for (const { id, at, offset, text } of messages) {
            // Pages start a little before the requested offset.
            if (offset >= replay.offset) this.say({ channel: replay.channel, place: 'replay', id, at, text, viewers: this.#viewers.get(replay.channel) ?? null, vodId: replay.vodId, offset });
        }
        const last = messages.at(-1)?.offset ?? replay.offset;
        if (last > replay.offset) { replay.offset = last; replay.stuck = 0; }
        // More than a page within one second: step over it in growing strides.
        else if (more) replay.offset += 2 ** replay.stuck++;
        return more && replay.stuck < 12;
    }

    /** New domains or keywords make old progress useless: read everything again. */
    #loadProgress() {
        const key = this.detectorKey();
        if (!this.#progress) {
            try { this.#progress = readJson(this.progressFile); } catch { /* damaged: start over */ }
        }
        if (this.#progress?.key !== key || typeof this.#progress.replays !== 'object') this.#progress = { key, replays: {} };
        return this.#progress;
    }

    #saveProgress() {
        const cutoff = Date.now() - FORGET_AFTER;
        this.#progress.replays = Object.fromEntries(Object.entries(this.#progress.replays).filter(([, [, time]]) => time > cutoff));
        try { writeFileAtomic(this.progressFile, JSON.stringify(this.#progress)); }
        catch (error) { this.log('warn', `Could not save how far replays were read: ${error.message}`); }
    }

    async close() { this.chat.close(); }
}
