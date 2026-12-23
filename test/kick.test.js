import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HttpError } from '../src/net.js';
import { KickSource } from '../src/sources/kick.js';
import { fakeSettings } from './helpers.js';

const never = new AbortController().signal;
const stream = (id, viewers = 5) => ({ id: `l${id}`, title: `title ${id}`, viewer_count: viewers, channel: { id, username: `user_${id}` } });

function setup(answer, values) {
    const logs = [];
    const kick = new KickSource({ settings: fakeSettings(values), pause: 0, cooldown: 1, log: (level, message) => logs.push(message), request: async url => answer(new URL(url)) });
    const texts = [];
    kick.on('text', text => texts.push(text));
    return { kick, texts, logs };
}

test('reads titles, chat and pinned messages from every page', async () => {
    const { kick, texts } = setup(url => {
        if (url.pathname.endsWith('/livestreams')) return url.searchParams.get('after') ? { data: { livestreams: [stream(2), stream(1)], pagination: {} } } : { data: { livestreams: [stream(1)], pagination: { next_cursor: 'n' } } };
        return { data: { messages: [{ id: 'm', content: 'hello', created_at: '2026-01-01T00:00:00Z' }, { id: 'x' }], pinned_message: { message: { id: 'p', content: 'read this' } } } };
    });
    await kick.scan(never);
    assert.equal(kick.status.channels, 2);
    assert.deepEqual(texts.filter(text => text.channel === 'user_1').map(({ place, text }) => [place, text]), [['title', 'title 1'], ['chat', 'hello'], ['pinned', 'read this']]);
    assert.ok(texts.every(text => text.viewers === 5 && text.source === 'kick'));
});

test('one unreadable chat is a warning, all of them are an error', async () => {
    let broken = 1;
    const { kick, logs } = setup(url => {
        if (url.pathname.endsWith('/livestreams')) return { data: { livestreams: [stream(1), stream(2)] } };
        if (Number(url.pathname.split('/')[4]) <= broken) throw new HttpError(429);
        return { data: { messages: [] } };
    });
    await kick.scan(never);
    assert.match(logs[0], /Could not read 1 of 2 chats: HTTP 429/);
    broken = 2;
    await assert.rejects(kick.scan(never), /refused every chat/);
});

test('one refusal makes everyone wait, and nothing is lost', async () => {
    let refusals = 6;
    const times = [];
    const { kick, texts, logs } = setup(url => {
        if (url.pathname.endsWith('/livestreams')) return { data: { livestreams: Array.from({ length: 9 }, (_, i) => stream(i + 1)) } };
        times.push(performance.now());
        if (refusals-- > 0) throw new HttpError(429);
        return { data: { messages: [{ id: url.pathname, content: 'hi' }] } };
    });
    kick.cooldown = 20;
    await kick.scan(never);
    assert.equal(texts.filter(text => text.place === 'chat').length, 9);
    assert.ok(times[3] - times[2] >= 15, 'all three workers paused');
    assert.ok(!logs.some(message => /Could not read/.test(message)));
});

test('explains a blocked request and an unknown answer', async () => {
    await assert.rejects(setup(() => { throw new HttpError(403); }).kick.scan(never), /Kick blocked the request/);
    await assert.rejects(setup(() => ({ message: 'hi' })).kick.scan(never), /unknown format/);
});

test('respects the audience limit', async () => {
    const { kick, texts } = setup(url => (url.pathname.endsWith('/livestreams') ? { data: { livestreams: [stream(1, 3), stream(2, 30)] } } : { data: { messages: [] } }), { 'kick.maxViewers': 10 });
    await kick.scan(never);
    assert.deepEqual(texts.map(text => text.channel), ['user_1']);
});
