import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { Engine } from '../src/engine.js';
import { COLORS, css } from '../src/shared/palette.js';
import { binOf, BINS, BINS_PER_SOURCE, decodeLevels } from '../src/shared/spectrum.js';
import { Source } from '../src/sources/source.js';
import { testEngine } from './engine-fixture.js';
import { temporaryDir, until } from './helpers.js';

test('turns what sources say into servers, mentions and waterfall rows', async t => {
    const { engine, hear } = testEngine(t);
    hear({ id: '1', text: 'join play.aternos.me and second.exaroton.me' });
    hear({ id: '1', text: 'join play.aternos.me and second.exaroton.me' });
    hear({ id: '2', text: 'aternos is slow' });
    hear({ id: '2', text: 'aternos is slow' });
    hear({ id: '3', text: 'hello', source: 'kick', channel: 'bob' });
    const { servers, mentions, sources } = engine.snapshot();
    assert.deepEqual(servers.map(server => [server.address, server.count]), [['play.aternos.me', 1], ['second.exaroton.me', 1]]);
    assert.deepEqual(mentions.map(({ text, keyword }) => [text, keyword]), [['aternos is slow', 'aternos']]);
    assert.deepEqual(sources.map(({ read, found }) => [read, found]), [[2, 2], [1, 0]]);
    const row = engine.activity.tick();
    const levels = decodeLevels(row.levels);
    assert.deepEqual([levels.length, levels[binOf('twitch', 'alice')], levels[binOf('kick', 'bob')]], [BINS, 2, 1]);
    assert.ok(binOf('twitch', 'alice') < BINS_PER_SOURCE && binOf('kick', 'bob') >= BINS_PER_SOURCE);
    assert.deepEqual(row.hits.map(([, address]) => address), ['play.aternos.me', 'second.exaroton.me']);
});

test('new search terms apply to the very next message', t => {
    const { engine, hear } = testEngine(t);
    hear({ id: '1', text: 'play.example.net' });
    engine.updateSettings({ values: { 'listen.domains': ['example.net'] } });
    hear({ id: '2', text: 'play.example.net' });
    assert.equal(engine.ledger.query()[0].count, 1);
    assert.throws(() => engine.updateSettings({ values: { 'listen.domains': [] } }), /at least one/);
});

test('alerts Discord once per server, not again after a restart', async t => {
    const sent = [];
    const alertRequest = async (url, { body }) => { sent.push(JSON.parse(body)); };
    const { engine, dir, hear } = testEngine(t, { alertRequest });
    engine.alerts.settleMs = 1;
    engine.updateSettings({ secrets: { twitchWebhook: 'https://discord.com/api/webhooks/1/x' } });
    hear({ id: '1', text: 'play.aternos.me' });
    hear({ id: '2', text: 'play.aternos.me again' });
    await until(() => sent.length);
    await engine.close();
    const again = new Engine({ dataDir: dir, configDir: dir, alertRequest, sources: () => [new Source('twitch')] }).open();
    t.after(() => again.close());
    again.sources.twitch.say({ channel: 'x', place: 'chat', id: '3', text: 'play.aternos.me' });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(sent.length, 1);
    assert.equal(again.ledger.query()[0].count, 3);
});

test('checks only servers from the list, one question at a time', async t => {
    let asked = 0;
    const { engine, hear } = testEngine(t, { check: async () => { asked++; await new Promise(setImmediate); return { state: 'asleep', checkedAt: '2026-01-01T00:00:00Z' }; } });
    hear({ text: 'play.aternos.me' });
    assert.equal(await engine.checkServer('192.168.0.1'), null);
    const [server] = await Promise.all([engine.checkServer('play.aternos.me'), engine.checkServer('play.aternos.me')]);
    assert.deepEqual([asked, server.status.state], [1, 'asleep']);
});

test('the demo never touches the disk', async t => {
    const dir = temporaryDir(t);
    const engine = new Engine({ demo: true, dataDir: path.join(dir, 'data'), configDir: path.join(dir, 'config') }).open();
    engine.autoStart();
    await until(() => engine.ledger.servers.size >= 3);
    engine.updateSettings({ values: { 'twitch.maxViewers': 3 } });
    await engine.close();
    assert.deepEqual(fs.readdirSync(dir), []);
});

test('the browser and the terminal use the same colors', () => {
    const style = fs.readFileSync(new URL('../src/web/public/style.css', import.meta.url), 'utf8');
    for (const [name, color] of Object.entries(COLORS)) assert.ok(style.includes(`--${name}: ${css(color)};`), name);
});
