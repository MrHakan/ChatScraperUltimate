import { setTimeout as delay } from 'node:timers/promises';
import { HttpError, chunk, requestJson } from '../net.js';
import { LANGUAGES } from '../settings.js';

const GQL_URL = 'https://gql.twitch.tv/gql';
// The public client id of twitch.tv itself. It identifies the website, not a user.
const WEB_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const MINECRAFT = { name: 'Minecraft', id: '27471' };
const COMMENTS_QUERY = 'b70a3591ff0f4e0313d126c6a1502d79a1c02baebb288227c582044aa76adf6a';
const SORTS = ['VIEWER_COUNT_ASC', 'RECENT', 'VIEWER_COUNT'];

/** Operations per request. */
const BATCH = 30;
/** Replays per `readReplays` call. One slot is kept for the control question. */
export const REPLAY_BATCH = BATCH - 1;
// Measured in December 2026: Twitch answers 100 replay chat questions per ten
// seconds. After that it does not refuse, it says "no messages" until the ten
// seconds are over.
const REPLAY_INTERVAL = 3500;
const REPLAY_WINDOW = 10_000;

/**
 * Read-only access to public Twitch data.
 *
 * Works without an account through the website's own GraphQL API. That API only
 * serves the first page of a list to anonymous callers, so streams are listed
 * per language, and replay chat is addressed by time offset instead of cursor.
 */
export class TwitchApi {
    constructor({ credentials = () => null, request = requestJson, log = () => {}, replayInterval = REPLAY_INTERVAL, replayWindow = REPLAY_WINDOW } = {}) {
        Object.assign(this, { credentials, request, log, replayInterval, replayWindow });
    }

    #token = null;
    /** A replay position known to have messages. */
    #control = null;
    #nextReplayAt = 0;

    async #gql(operations, signal) {
        const parts = await this.request(GQL_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Client-ID': WEB_CLIENT_ID },
            body: JSON.stringify(operations),
        }, { signal });
        if (!Array.isArray(parts) || parts.length !== operations.length) throw new Error('Twitch sent an answer in an unknown format');
        return parts;
    }

    /** Live Minecraft streams as { id, channel, title, viewers }. */
    async listStreams({ languages = [] } = {}, signal) {
        if (this.credentials()) {
            try {
                return await this.#listWithAccount(languages, signal);
            } catch (error) {
                if (signal?.aborted) throw error;
                this.log('warn', `Twitch did not accept the client ID and secret (${error.message}). Listing streams without them`);
            }
        }
        return this.#listAnonymously(languages.length ? languages : LANGUAGES, signal);
    }

    async #listAnonymously(languages, signal) {
        const operations = SORTS.flatMap(sort => languages.map(language => ({
            query: 'query($game:String!,$options:GameStreamOptions){game(name:$game){streams(first:100,options:$options){edges{node{id title viewersCount broadcaster{login}}}}}}',
            variables: { game: MINECRAFT.name, options: { sort, broadcasterLanguages: [language] } },
        })));
        const streams = new Map();
        let answered = 0;
        for (const batch of chunk(operations, BATCH)) {
            for (const part of await this.#gql(batch, signal)) {
                const edges = part?.data?.game?.streams?.edges;
                if (!Array.isArray(edges)) continue;
                answered++;
                for (const { node } of edges) {
                    if (node?.broadcaster?.login) streams.set(node.id, { id: node.id, channel: node.broadcaster.login, title: node.title ?? '', viewers: node.viewersCount ?? 0 });
                }
            }
        }
        if (!answered) throw new Error('Twitch did not return a stream list');
        return [...streams.values()];
    }

    /** The official API pages through every stream, but needs a registered app. */
    async #listWithAccount(languages, signal) {
        const { id, secret } = this.credentials();
        if (!this.#token || this.#token.id !== id || this.#token.expires < Date.now()) {
            const answer = await this.request('https://id.twitch.tv/oauth2/token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ client_id: id, client_secret: secret, grant_type: 'client_credentials' }).toString(),
            }, { signal });
            if (!answer?.access_token) throw new Error('no access token');
            this.#token = { id, value: answer.access_token, expires: Date.now() + (answer.expires_in - 60) * 1000 };
        }
        const streams = new Map();
        const query = new URLSearchParams([['game_id', MINECRAFT.id], ['first', '100'], ...languages.map(l => ['language', l.toLowerCase()])]);
        for (let page = 0; page < 200; page++) {
            let answer;
            try {
                answer = await this.request(`https://api.twitch.tv/helix/streams?${query}`, { headers: { 'Client-ID': id, Authorization: `Bearer ${this.#token.value}` } }, { signal });
            } catch (error) {
                if (error instanceof HttpError && error.status === 401) this.#token = null;
                throw error;
            }
            if (!Array.isArray(answer?.data)) throw new Error('unknown answer format');
            const before = streams.size;
            for (const s of answer.data) if (s.user_login) streams.set(s.id, { id: s.id, channel: s.user_login, title: s.title ?? '', viewers: s.viewer_count ?? 0 });
            const cursor = answer.pagination?.cursor;
            if (!cursor || streams.size === before) break;
            query.set('after', cursor);
        }
        return [...streams.values()];
    }

    /** The newest recordings of each channel as [{ vodId, channel }]. */
    async listReplays(channels, perChannel, signal) {
        const replays = [];
        for (const batch of chunk(channels, BATCH)) {
            const parts = await this.#gql(batch.map(login => ({
                query: 'query($login:String!,$limit:Int!){user(login:$login){videos(first:$limit,type:ARCHIVE,sort:TIME){edges{node{id}}}}}',
                variables: { login, limit: perChannel },
            })), signal);
            parts.forEach((part, i) => {
                for (const edge of part?.data?.user?.videos?.edges ?? []) if (edge?.node?.id) replays.push({ vodId: edge.node.id, channel: batch[i] });
            });
        }
        return replays;
    }

    /**
     * Reads the chat around one time offset for up to REPLAY_BATCH replays.
     * Each answer is { messages, more }, { failed: reason }, or { retry: true }
     * when Twitch may have been hiding messages.
     *
     * To notice that, every request also asks about a position that certainly
     * has messages. If that comes back empty, no other empty answer counts.
     */
    async readReplays(positions, signal) {
        const wait = this.#nextReplayAt - Date.now();
        if (wait > 0) await delay(wait, undefined, { signal });
        const asked = this.#control ? [...positions, this.#control] : positions;
        const answers = (await this.#gql(asked.map(({ vodId, offset }) => ({
            operationName: 'VideoCommentsByOffsetOrCursor',
            variables: { videoID: vodId, contentOffsetSeconds: offset },
            extensions: { persistedQuery: { version: 1, sha256Hash: COMMENTS_QUERY } },
        })), signal)).map(parseComments);
        const isEmpty = answer => answer.messages?.length === 0;
        const honest = this.#control ? !isEmpty(answers.pop()) : answers.some(answer => !isEmpty(answer));
        this.#nextReplayAt = Date.now() + (honest ? this.replayInterval : this.replayWindow);

        const spoken = answers.findIndex(answer => answer.messages?.length);
        this.#control = spoken >= 0 ? { vodId: positions[spoken].vodId, offset: positions[spoken].offset } : honest ? this.#control : null;
        // An offset we already reached has at least the message found there.
        return answers.map((answer, i) => (isEmpty(answer) && !answer.gone && (!honest || positions[i].offset > 0) ? { retry: true } : answer));
    }
}

function parseComments(part) {
    if (part?.errors?.length) return { failed: part.errors[0].message ?? 'unknown error' };
    const comments = part?.data?.video?.comments;
    // Deleted recordings and recordings without chat have nothing to read.
    if (!comments) return { messages: [], more: false, gone: true };
    if (!Array.isArray(comments.edges)) return { failed: 'unknown answer format' };
    const messages = comments.edges.filter(edge => edge?.node?.id).map(({ node }) => ({
        id: node.id, at: node.createdAt, offset: node.contentOffsetSeconds ?? 0,
        text: (node.message?.fragments ?? []).map(fragment => fragment.text ?? '').join(''),
    }));
    return { messages, more: comments.pageInfo?.hasNextPage === true };
}
