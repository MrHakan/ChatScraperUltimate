import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { Terminal } from '../src/terminal/app.js';
import { Screen, fit, textWidth, wrap } from '../src/terminal/screen.js';
import { testEngine } from './engine-fixture.js';
import { until } from './helpers.js';

function setup(t, columns = 120, rows = 40, options = {}) {
    const { engine, hear, dir } = testEngine(t);
    const input = Object.assign(new PassThrough(), { raw: null, setRawMode(value) { this.raw = value; } });
    const output = Object.assign(new PassThrough(), { columns, rows, isTTY: true, written: '' });
    output.on('data', data => { output.written += data; });
    const opened = [];
    const terminal = new Terminal(engine, { screen: new Screen({ input, output }), consoleUrl: 'http://localhost:1', openBrowser: url => opened.push(url), exportDir: dir, ...options });
    terminal.open();
    t.after(() => terminal.close());
    const type = async (...keys) => { for (const key of keys) input.write(key); await new Promise(setImmediate); };
    const shown = () => { terminal.render(); return terminal.screen.lines.join('\n'); };
    return { engine, hear, terminal, input, output, opened, type, shown, dir };
}

for (const [columns, rows] of [[200, 60], [120, 40], [80, 24], [50, 14], [20, 5]]) {
    test(`draws every view at ${columns}×${rows}`, async t => {
        const { hear, engine, type, shown, terminal } = setup(t, columns, rows);
        hear({ text: 'play.aternos.me 🎉 日本語 '.repeat(12) });
        hear({ id: 'x', text: 'aternos' });
        engine.activity.tick();
        assert.match(shown(), rows > 6 ? /play/ : /Chat/);
        for (const keys of [['\r'], ['\x1b'], ['\t'], ['\t'], ['\t'], ['?'], ['?'], ['/', 'play']]) {
            await type(...keys);
            assert.ok(terminal.screen.lines.every(line => textWidth(line) === columns), `${keys} keeps the width`);
        }
    });
}

test('real key presses move, mark as read, favorite and archive', async t => {
    const { hear, engine, type, shown } = setup(t);
    hear({ id: '1', text: 'one.aternos.me', at: '2026-01-01T00:00:00Z' });
    hear({ id: '2', text: 'two.aternos.me', at: '2026-01-02T00:00:00Z' });
    const server = address => engine.ledger.servers.get(address);
    await type('\x1b[B');
    assert.deepEqual([server('one.aternos.me').unread, server('two.aternos.me').unread], [false, true]);
    await type('f');
    assert.equal(server('one.aternos.me').favorite, true);
    await type('a');
    assert.equal(server('one.aternos.me').archived, true);
    assert.ok(!shown().includes('one.aternos.me'));
    await type('t', 't', 't');
    assert.match(shown(), /Archived, Last mentioned/);
    assert.ok(shown().includes('one.aternos.me'));
});

test('typing a search never triggers a shortcut', async t => {
    let quits = 0;
    const { hear, engine, type, shown, terminal } = setup(t, 120, 40, { onQuit: () => quits++ });
    hear({ id: '1', text: 'sparrow.aternos.me' });
    hear({ id: '2', text: 'other.aternos.me' });
    await type('/', ...'sparxq', '\x7f', '\x7f');
    assert.deepEqual([terminal.filters.search, quits, engine.sources.twitch.status.state], ['spar', 0, 'stopped']);
    assert.ok(!shown().includes('other.aternos.me'));
    await type('\r');
    assert.equal(terminal.mode, null);
    await type('\x03');
    assert.equal(quits, 1);
});

test('copies, opens, checks, exports and controls sources', async t => {
    const { hear, engine, type, shown, output, opened, dir } = setup(t);
    hear({ text: 'play.aternos.me', vodId: '12', offset: 90 });
    await type('c');
    assert.ok(output.written.includes(`\x1b]52;c;${Buffer.from('play.aternos.me').toString('base64')}\x07`));
    await type('l', 'w');
    assert.deepEqual(opened, ['https://twitch.tv/videos/12?t=90s', 'http://localhost:1']);
    await type('g');
    await until(() => shown().includes('Online, 1 of 5 players'));
    await type('e');
    assert.ok(fs.readdirSync(dir).some(name => /^servers-.*\.json$/.test(name)));
    await type('2');
    assert.deepEqual([engine.sources.twitch.status.state, engine.sources.kick.status.state], ['stopped', 'running']);
    await type('s');
    await until(() => engine.sources.kick.status.state === 'stopped');
});

test('says what to do when there is nothing to show', async t => {
    const { type, shown } = setup(t);
    assert.match(shown(), /Press S to start listening/);
    await type('c');
    assert.match(shown(), /There is no server to do that with/);
    await type('/', 'zzz', '\r');
    assert.match(shown(), /No server matches/);
});

test('gives the terminal back exactly once', t => {
    const { terminal, input, output } = setup(t);
    assert.equal(input.raw, true);
    terminal.close();
    terminal.close();
    assert.equal(input.raw, false);
    assert.equal(output.written.split('\x1b[?1049l').length, 2);
    assert.ok(output.written.endsWith('\x1b[?25h\x1b[?1049l'));
});

test('sends only what changed', async t => {
    const { terminal, output } = setup(t);
    terminal.render();
    await new Promise(setImmediate);
    output.written = '';
    terminal.render();
    await new Promise(setImmediate);
    assert.equal(output.written, '');
});

test('measures, cuts and wraps wide text', () => {
    assert.equal(textWidth('a日🎉e\u0301'), 6);
    assert.equal(fit('日本語テキスト', 6), '日本…');
    assert.deepEqual(wrap('one two three', 7), ['one two', 'three']);
    assert.deepEqual(wrap('abcdefgh', 3), ['abc', 'def', 'gh']);
    assert.deepEqual(wrap('日本', 1), ['日本']);
});
