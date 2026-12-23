import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HttpError } from '../src/net.js';
import { REPLAY_BATCH, TwitchApi } from '../src/sources/twitch-api.js';
import { TwitchSource } from '../src/sources/twitch.js';
import { fakeSettings, temporaryDir } from './helpers.js';

const never = new AbortController().signal;
const silentChat = () => ({ on() {}, tune(channels) { this.channels = channels; }, close() { this.closed = true; } });

/** Pretends to be Twitch's replay chat: pages by offset, silently empty once `budget` is used up. */
function fakeReplays(recordings, { pageSize = 3, budget = Infinity } = {}) {
    const calls = [];
    const state = { budget, calls };
    state.request = async (url, { body }) => {
        const operations = JSON.parse(body);
        calls.push(operations.map(({ variables }) => variables));
        return operations.map(({ variables: { videoID, contentOffsetSeconds } }) => {
            const all = recordings[videoID];
            if (!all) return { data: { video: null } };
            if (state.budget-- <= 0) return { data: { video: { comments: { edges: [], pageInfo: { hasNextPage: false } } } } };
            // Like the real service, pages start a little before the offset.
            const from = Math.max(0, all.findIndex(m => m.offset >= contentOffsetSeconds) - 1);
            const page = all.slice(from, from + pageSize);
            return { data: { video: { comments: { edges: page.map(m => ({ node: { id: m.id, createdAt: '2026-01-01T00:00:00Z', contentOffsetSeconds: m.offset, message: { fragments: [{ text: m.text.slice(0, 2) }, { text: m.text.slice(2) }] } } })), pageInfo: { hasNextPage: from + pageSize < all.length } } } } };
        });
    };
    return state;
}

function source(t, recordings, options, dir = temporaryDir(t)) {
    const twitch = fakeReplays(recordings, options);
    const api = new TwitchApi({ request: twitch.request, replayInterval: 0, replayWindow: 0 });
    api.listStreams = async () => Object.keys(recordings).map((id, i) => ({ id: `s${id}`, channel: `c${id}`, title: `title ${id}`, viewers: i }));
    api.listReplays = async () => Object.keys(recordings).map(id => ({ vodId: id, channel: `c${id}` }));
    const logs = [];
    const result = new TwitchSource({ settings: fakeSettings(), dataDir: dir, detectorKey: () => result.key ?? 'k', api, chat: silentChat(), log: (level, message) => logs.push(`${level}: ${message}`) });
    const texts = [];
    result.on('text', text => texts.push(text));
    return { source: result, texts, twitch, logs, dir, replayed: () => texts.filter(text => text.place === 'replay').map(text => text.id) };
}

const chat = (id, offsets) => offsets.map((offset, i) => ({ id: `${id}-${i}`, offset, text: `message ${i}` }));

test('reads a replay to its end by offset and continues there next time', async t => {
    const recordings = { 1: chat('a', [5, 9, 9, 20, 300, 301, 302, 900]) };
    const first = source(t, recordings);
    await first.source.scan(never);
    assert.deepEqual([...new Set(first.replayed())], recordings[1].map(m => m.id));
    assert.deepEqual([first.texts.find(m => m.id === 'a-3').text, first.texts.find(m => m.id === 'a-3').offset], ['message 3', 20]);

    recordings[1].push({ id: 'a-new', offset: 950, text: 'later' });
    const second = source(t, recordings, {}, first.dir);
    await second.source.scan(never);
    assert.deepEqual(second.replayed(), ['a-7', 'a-new']);
});

test('takes turns between replays and continues unfinished ones in the next round', async t => {
    const recordings = { 1: chat('long', Array.from({ length: 60 }, (_, i) => i * 10)), ...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [i + 2, chat(`s${i}`, [1])])) };
    const { source: twitch, replayed, twitch: service } = source(t, recordings, { pageSize: 10 });
    // No time at all: every round may ask exactly once.
    twitch.settings = fakeSettings({ 'twitch.scanMinutes': 0 });
    assert.deepEqual(await twitch.scan(never), { again: true });
    assert.equal(service.calls.length, 1);
    await twitch.scan(never);
    assert.equal(new Set(replayed().filter(id => id.startsWith('s'))).size, 30);
    for (let round = 0; round < 12; round++) await twitch.scan(never);
    assert.equal(new Set(replayed()).size, 90);
});

test('gets past a second with more messages than one page holds', async t => {
    const recordings = { 1: chat('a', [...Array(9).fill(4), 30]) };
    const { source: twitch, replayed } = source(t, recordings);
    await twitch.scan(never);
    assert.ok(replayed().includes('a-9'));
});

test('notices when Twitch hides messages instead of refusing', async t => {
    const recordings = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [i + 1, chat(`v${i + 1}`, [3])]));
    const { source: twitch, replayed, twitch: service } = source(t, recordings, { budget: 35 });
    const { request } = service;
    let requests = 0;
    // The first requests exhaust the budget; it returns two requests later.
    twitch.api.request = async (...args) => { if (++requests === 4) service.budget = Infinity; return request(...args); };
    await twitch.scan(never);
    assert.equal(new Set(replayed()).size, 40);
    assert.ok(service.calls.every(call => call.length <= REPLAY_BATCH + 1));
});

test('gives up politely when replays stay hidden, and tries again next time', async t => {
    const recordings = { 1: chat('a', [3]), 2: chat('b', [3]) };
    const first = source(t, recordings, { budget: 0 });
    await assert.rejects(first.source.scan(never), /refused every replay chat/);
    assert.match(first.logs.join(), /Skipped 2 of 2 replays/);
    const second = source(t, recordings, {}, first.dir);
    await second.source.scan(never);
    assert.equal(second.replayed().length, 2);
});

test('reads replays again when the search terms change', async t => {
    const { source: twitch, replayed } = source(t, { 1: chat('a', [3, 8]) });
    await twitch.scan(never);
    twitch.key = 'other';
    await twitch.scan(never);
    assert.equal(replayed().length, 4);
});

test('skips large streams and opens the busiest chats first', async t => {
    const { source: twitch, texts } = source(t, {});
    twitch.api.listStreams = async () => [1, 9, 11, 4].map(viewers => ({ id: `${viewers}`, channel: `c${viewers}`, title: 'hi', viewers }));
    twitch.settings = fakeSettings({ 'twitch.liveChats': 2, 'twitch.replays': 0 });
    await twitch.scan(never);
    assert.deepEqual(twitch.chat.channels, ['c9', 'c4']);
    assert.deepEqual(texts.map(text => text.channel), ['c9', 'c4', 'c1']);
});

test('stopping interrupts a scan and closes the chat', async t => {
    const { source: twitch } = source(t, {});
    let asked;
    const started = new Promise(resolve => { asked = resolve; });
    twitch.api.listStreams = (_, signal) => new Promise((_, reject) => { asked(); signal.addEventListener('abort', () => reject(signal.reason)); });
    twitch.start();
    await started;
    await twitch.stop();
    assert.equal(twitch.status.state, 'stopped');
    assert.ok(twitch.chat.closed);
});

test('lists streams without an account, once per language', async () => {
    const bodies = [];
    const api = new TwitchApi({ request: async (url, { body }) => {
        bodies.push(...JSON.parse(body));
        return JSON.parse(body).map((_, i) => (i === 1 ? { errors: [{ message: 'busy' }] } : { data: { game: { streams: { edges: [{ node: { id: '1', title: 'a', viewersCount: 2, broadcaster: { login: 'alice' } } }, { node: { id: '2', broadcaster: null } }] } } } }));
    } });
    assert.deepEqual(await api.listStreams({ languages: ['TR'] }, never), [{ id: '1', channel: 'alice', title: 'a', viewers: 2 }]);
    assert.ok(bodies.every(({ variables }) => variables.options.broadcasterLanguages[0] === 'TR'));
    const broken = new TwitchApi({ request: async (url, { body }) => JSON.parse(body).map(() => ({ errors: [{}] })) });
    await assert.rejects(broken.listStreams({}, never), /did not return a stream list/);
});

test('uses the official API with an account and falls back without it', async () => {
    const urls = [];
    let isTokenAccepted = true;
    const request = async (url, { body } = {}) => {
        urls.push(url.split('?')[0]);
        if (url.includes('oauth2')) { if (!isTokenAccepted) throw new HttpError(403); return { access_token: 't', expires_in: 3600 }; }
        if (url.includes('helix')) return url.includes('after=') ? { data: [{ id: '2', user_login: 'bob', title: '', viewer_count: 1 }], pagination: {} } : { data: [{ id: '1', user_login: 'alice', title: 'x', viewer_count: 3 }], pagination: { cursor: 'n' } };
        return JSON.parse(body).map(() => ({ data: { game: { streams: { edges: [] } } } }));
    };
    const logs = [];
    const make = () => new TwitchApi({ request, credentials: () => ({ id: 'i', secret: 's' }), log: (level, message) => logs.push(message) });
    assert.deepEqual((await make().listStreams({}, never)).map(stream => stream.channel), ['alice', 'bob']);
    isTokenAccepted = false;
    assert.deepEqual(await make().listStreams({ languages: ['EN'] }, never), []);
    assert.equal(urls.at(-1), 'https://gql.twitch.tv/gql');
    assert.match(logs[0], /did not accept/);
});
