import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TwitchChat, parseLine } from '../src/sources/twitch-chat.js';
import { until } from './helpers.js';

function setup(t, options = {}) {
    const sockets = [];
    class FakeSocket extends EventTarget {
        constructor() { super(); this.sent = []; sockets.push(this); queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
        send(line) { this.sent.push(line); if (line.startsWith('NICK')) queueMicrotask(() => this.receive(':tmi.twitch.tv 001 justinfan1 :Welcome')); }
        receive(...lines) { this.dispatchEvent(Object.assign(new Event('message'), { data: `${lines.join('\r\n')}\r\n` })); }
        close() { this.closed = true; this.dispatchEvent(new Event('close')); }
        get joins() { return this.sent.filter(line => line.startsWith('JOIN')); }
    }
    const chat = new TwitchChat({ WebSocketImpl: FakeSocket, joinEvery: 5, firstRetry: 5, ...options });
    t.after(() => chat.close());
    const messages = [];
    chat.on('message', message => messages.push(message));
    return { chat, sockets, messages };
}

test('parses tags, parameters and trailing text', () => {
    assert.deepEqual(parseLine('@id=x;reply=a=b :bob!bob@bob PRIVMSG #alice :hi :) there'), { tags: { id: 'x', reply: 'a=b' }, command: 'PRIVMSG', params: ['#alice'], text: 'hi :) there' });
    assert.equal(parseLine('PING :tmi.twitch.tv').text, 'tmi.twitch.tv');
});

test('connects anonymously, answers pings and passes messages on', async t => {
    const { chat, sockets, messages } = setup(t);
    chat.tune(['alice']);
    const socket = await until(() => sockets[0]);
    await until(() => socket.joins.length);
    assert.ok(socket.sent.some(line => /^NICK justinfan\d+$/.test(line)));
    socket.receive('PING :tmi.twitch.tv', '@id=abc;tmi-sent-ts=1767261600000 :bob!bob@bob PRIVMSG #alice :join play.aternos.me', '@id=d;tmi-sent-ts=1 :bob!b@b PRIVMSG #alice :\x01ACTION waves\x01');
    assert.ok(socket.sent.includes('PONG :tmi.twitch.tv'));
    assert.deepEqual(messages[0], { channel: 'alice', id: 'abc', at: 1767261600000, text: 'join play.aternos.me' });
    assert.equal(messages[1].text, 'waves');
});

test('joins at most twenty chats at a time', async t => {
    const { chat, sockets } = setup(t);
    chat.tune(Array.from({ length: 45 }, (_, i) => `c${i}`));
    await until(() => sockets[0]?.joins.length === 3, 'three joins');
    assert.deepEqual(sockets[0].joins.map(line => line.split(',').length), [20, 20, 5]);
});

test('leaves and joins only what changed', async t => {
    const { chat, sockets } = setup(t);
    chat.tune(['a', 'b']);
    await until(() => sockets[0]?.joins.length);
    chat.tune(['b', 'c']);
    await until(() => sockets[0].joins.length === 2);
    assert.ok(sockets[0].sent.includes('PART #a'));
    assert.equal(sockets[0].joins[1], 'JOIN #c');
});

test('reconnects with the same chats after a lost connection, but not after close', async t => {
    const { chat, sockets } = setup(t);
    chat.tune(['a']);
    await until(() => sockets[0]?.joins.length);
    sockets[0].close();
    await until(() => sockets[1]?.joins.length, 'the second connection');
    assert.equal(sockets[1].joins[0], 'JOIN #a');
    sockets[1].receive(':tmi.twitch.tv RECONNECT');
    await until(() => sockets[2]?.joins.length, 'the third connection');
    chat.close();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(sockets.length, 3);
    assert.ok(sockets[2].closed);
});
