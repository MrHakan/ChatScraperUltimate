import { EventEmitter } from 'node:events';

const URL = 'wss://irc-ws.chat.twitch.tv:443';
// Twitch allows 20 joins per 10 seconds. The spare half second absorbs jitter.
const JOIN_BATCH = 20;
const JOIN_EVERY = 10_500;
// Twitch pings about every five minutes, so silence beyond that is a dead link.
const SILENCE_LIMIT = 6 * 60_000;
const LONGEST_RETRY = 60_000;

/** Splits one IRC line into its tags, command, parameters and trailing text. */
export function parseLine(line) {
    const match = /^(?:@(\S+) )?(?::\S+ )?(\S+)((?: [^:\s]\S*)*)(?: :(.*))?$/s.exec(line);
    if (!match) return null;
    const [, tags = '', command, params, text = ''] = match;
    return { tags: Object.fromEntries(tags.split(';').map(tag => tag.split(/=(.*)/s, 2))), command, params: params.trim().split(' '), text };
}

/**
 * Listens to many Twitch chats over one anonymous, read-only connection.
 *
 * `tune(channels)` says which chats should be open. Joining is paced to
 * Twitch's limit, and a lost connection is reopened with the same chats.
 * Emits `message` ({ channel, id, at, text }) and `status` ({ joined, wanted }).
 */
export class TwitchChat extends EventEmitter {
    constructor({ WebSocketImpl = globalThis.WebSocket, url = URL, joinEvery = JOIN_EVERY, firstRetry = 1000, log = () => {} } = {}) {
        super();
        Object.assign(this, { WebSocketImpl, url, joinEvery, firstRetry, log });
    }

    #socket = null;
    #wanted = new Set();
    #joined = new Set();
    #ready = false;
    #failures = 0;
    #joinTimer = null;
    #retryTimer = null;
    #silenceTimer = null;

    tune(channels) {
        this.#wanted = new Set(channels);
        if (!this.#wanted.size) return this.close();
        if (this.#ready) this.#sync();
        else if (!this.#socket && !this.#retryTimer) this.#connect();
        this.#report();
    }

    close() {
        this.#wanted.clear();
        clearTimeout(this.#retryTimer);
        this.#retryTimer = null;
        this.#drop();
        this.#report();
    }

    #report() { this.emit('status', { joined: this.#joined.size, wanted: this.#wanted.size }); }

    /** Forgets the current connection without scheduling another. */
    #drop() {
        clearTimeout(this.#joinTimer);
        clearTimeout(this.#silenceTimer);
        this.#joinTimer = null;
        this.#ready = false;
        this.#joined.clear();
        const socket = this.#socket;
        this.#socket = null;
        try { socket?.close(); } catch { /* it never opened */ }
    }

    #connect() {
        const socket = new this.WebSocketImpl(this.url);
        this.#socket = socket;
        const current = handler => event => { if (this.#socket === socket) handler(event); };
        socket.addEventListener('open', current(() => {
            this.#heardFrom();
            socket.send('CAP REQ :twitch.tv/tags');
            socket.send(`NICK justinfan${10_000 + Math.floor(Math.random() * 80_000)}`);
        }));
        socket.addEventListener('message', current(event => {
            this.#heardFrom();
            for (const line of String(event.data).split('\r\n')) if (line) this.#receive(line);
        }));
        socket.addEventListener('close', current(() => this.#lost('closed')));
        socket.addEventListener('error', current(() => this.#lost('failed')));
    }

    #heardFrom() {
        clearTimeout(this.#silenceTimer);
        this.#silenceTimer = setTimeout(() => this.#lost('went silent'), SILENCE_LIMIT).unref();
    }

    #lost(how) {
        this.#drop();
        const wait = Math.min(LONGEST_RETRY, this.firstRetry * 2 ** this.#failures++);
        this.log('warn', `The live chat connection ${how}. Reconnecting in ${Math.ceil(wait / 1000)} s`);
        this.#retryTimer = setTimeout(() => { this.#retryTimer = null; this.#connect(); }, wait);
        this.#report();
    }

    #receive(line) {
        const message = parseLine(line);
        if (!message) return;
        const { command, params, tags, text } = message;
        if (command === 'PRIVMSG') {
            const sent = Number(tags['tmi-sent-ts']);
            this.emit('message', {
                channel: params[0].slice(1), id: tags.id || `${params[0]}:${sent}:${text}`, at: sent || Date.now(),
                text: text.replace(/^\x01ACTION (.*)\x01$/s, '$1'),
            });
        } else if (command === 'PING') {
            this.#socket.send(`PONG :${text}`);
        } else if (command === '001') {
            this.#ready = true;
            this.#failures = 0;
            this.#sync();
        } else if (command === 'RECONNECT') {
            this.#lost('is being moved by Twitch');
        }
    }

    /** Leaves chats nobody wants anymore, then joins the next few missing ones. */
    #sync() {
        const leaving = [...this.#joined].filter(channel => !this.#wanted.has(channel));
        for (let i = 0; i < leaving.length; i += JOIN_BATCH) this.#socket.send(`PART ${leaving.slice(i, i + JOIN_BATCH).map(c => `#${c}`).join(',')}`);
        for (const channel of leaving) this.#joined.delete(channel);
        this.#join();
    }

    #join() {
        if (this.#joinTimer) return;
        const batch = [...this.#wanted].filter(channel => !this.#joined.has(channel)).slice(0, JOIN_BATCH);
        if (!batch.length) return;
        this.#socket.send(`JOIN ${batch.map(channel => `#${channel}`).join(',')}`);
        for (const channel of batch) this.#joined.add(channel);
        this.#report();
        this.#joinTimer = setTimeout(() => { this.#joinTimer = null; this.#join(); }, this.joinEvery);
    }
}
