import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { Ledger, publicServer, toCsv, toJson } from '../src/ledger.js';
import { mention, temporaryDir } from './helpers.js';

const open = (dir, options = {}) => {
    const ledger = new Ledger({ file: path.join(dir, 'discoveries.json'), ...options });
    ledger.load();
    return ledger;
};

test('counts each message once, however often it is read', t => {
    const ledger = open(temporaryDir(t));
    assert.equal(ledger.record(mention()).isNew, true);
    for (let i = 0; i < 5; i++) assert.equal(ledger.record(mention()), null);
    ledger.record(mention({ id: 'm2' }));
    ledger.record(mention({ id: 'm3', source: 'kick', channel: 'bob' }));
    const [server] = ledger.query();
    assert.equal(server.count, 3);
    assert.deepEqual(server.sightings.map(s => s.times).sort(), [1, 2]);
});

test('still knows counted messages after a restart', t => {
    const dir = temporaryDir(t);
    const first = open(dir);
    first.record(mention());
    first.close();
    const second = open(dir);
    assert.equal(second.record(mention()), null);
    assert.equal(second.query()[0].count, 1);
});

test('uses the time a message was sent, not the time it was read', t => {
    const ledger = open(temporaryDir(t));
    ledger.record(mention({ at: '2026-01-02T10:00:00Z' }));
    ledger.record(mention({ id: 'older', at: '2026-01-01T08:00:00Z' }));
    const [server] = ledger.query();
    assert.equal(server.firstSeen, '2026-01-01T08:00:00.000Z');
    assert.equal(server.lastSeen, '2026-01-02T10:00:00.000Z');
    assert.equal(server.sightings[0].at, '2026-01-02T10:00:00.000Z');
    ledger.record(mention({ id: 'broken', at: 'yesterday-ish' }), Date.parse('2026-01-03T00:00:00Z'));
    ledger.record(mention({ id: 'future', at: '2031-01-01T00:00:00Z' }), Date.parse('2026-01-04T00:00:00Z'));
    assert.equal(server.lastSeen, '2026-01-04T00:00:00.000Z');
});

test('a replay adds the exact moment to a message first heard live', t => {
    const ledger = open(temporaryDir(t));
    ledger.record(mention());
    ledger.record(mention({ place: 'replay', vodId: '99', offset: 61 }));
    const [server] = ledger.query();
    assert.equal(server.count, 1);
    assert.deepEqual([server.sightings.length, server.sightings[0].vodId, server.sightings[0].offset], [1, '99', 61]);
});

test('a title that stays up is refreshed without being counted again', t => {
    const ledger = open(temporaryDir(t));
    ledger.record(mention({ place: 'title', id: 'title', at: undefined }), Date.parse('2026-01-01T00:00:00Z'));
    ledger.record(mention({ place: 'title', id: 'title', at: undefined }), Date.parse('2026-01-01T01:00:00Z'));
    const [server] = ledger.query();
    assert.equal(server.count, 1);
    assert.equal(server.lastSeen, '2026-01-01T01:00:00.000Z');
});

test('search, source, status and sort work together', t => {
    const ledger = open(temporaryDir(t));
    ledger.record(mention({ address: 'build.aternos.me', text: 'build night', channel: 'alice' }));
    ledger.record(mention({ address: 'play.exaroton.me', id: 'k', source: 'kick', channel: 'bob', at: '2026-01-05T00:00:00Z' }));
    ledger.record(mention({ address: 'build.aternos.me', id: 'again' }));
    const addresses = filters => ledger.query(filters).map(server => server.address);
    assert.deepEqual(addresses(), ['play.exaroton.me', 'build.aternos.me']);
    assert.deepEqual(addresses({ sort: 'mentions' }), ['build.aternos.me', 'play.exaroton.me']);
    assert.deepEqual(addresses({ search: 'alice night' }), ['build.aternos.me']);
    assert.deepEqual(addresses({ search: 'bob', source: 'twitch' }), []);
    ledger.update('build.aternos.me', { favorite: true, unread: false });
    assert.deepEqual(addresses({ status: 'favorites' }), ['build.aternos.me']);
    assert.deepEqual(addresses({ status: 'unread' }), ['play.exaroton.me']);
    ledger.update('build.aternos.me', { archived: true });
    assert.deepEqual(addresses(), ['play.exaroton.me']);
    assert.deepEqual(addresses({ status: 'archived' }), ['build.aternos.me']);
    assert.equal(ledger.update('unknown.aternos.me', { favorite: true }), null);
});

test('makes room by dropping old servers, favorites last', t => {
    const ledger = open(temporaryDir(t), { maxServers: 2 });
    const removed = [];
    ledger.on('removed', addresses => removed.push(...addresses));
    ledger.record(mention({ address: 'one.aternos.me', at: '2026-01-01T00:00:00Z' }));
    ledger.update('one.aternos.me', { favorite: true });
    ledger.record(mention({ address: 'two.aternos.me', at: '2026-01-02T00:00:00Z' }));
    ledger.record(mention({ address: 'three.aternos.me', at: '2026-01-03T00:00:00Z' }));
    assert.deepEqual([...ledger.servers.keys()].sort(), ['one.aternos.me', 'three.aternos.me']);
    assert.deepEqual(removed, ['two.aternos.me']);
});

test('keeps a bounded amount of evidence', t => {
    const ledger = open(temporaryDir(t));
    for (let i = 0; i < 600; i++) ledger.record(mention({ id: `m${i}`, text: `message ${i}` }));
    const [server] = ledger.query();
    assert.deepEqual([server.count, server.sightings.length, server.seen.length], [600, 20, 400]);
    assert.ok(!('seen' in publicServer(server)));
});

test('upgrades version 1 history, keeps a backup and drops its inflated counts', t => {
    const dir = temporaryDir(t);
    const file = path.join(dir, 'discoveries.json');
    const old = { version: 1, records: [{
        address: 'play.aternos.me', firstSeen: '2026-01-01T00:00:00.000Z', lastSeen: '2026-01-02T00:00:00.000Z', count: 940, favorite: true, archived: false,
        sightings: [{ source: 'twitch', streamer: 'alice', location: 'VOD', viewers: 3, vodId: '55', offset: 12, message: 'play.aternos.me', lastSeen: '2026-01-02T00:00:00.000Z' }],
    }, { address: 'broken' }] };
    fs.writeFileSync(file, JSON.stringify(old));
    const ledger = open(dir);
    ledger.save();
    const [server] = open(dir).query();
    assert.deepEqual([server.count, server.favorite, server.unread, server.sightings[0].channel, server.sightings[0].place], [1, true, false, 'alice', 'replay']);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'discoveries.v1.json'))), old);
});

test('sets damaged history aside instead of overwriting it', t => {
    const dir = temporaryDir(t);
    fs.writeFileSync(path.join(dir, 'discoveries.json'), '{broken');
    const messages = [];
    const ledger = open(dir, { log: (level, message) => messages.push(message) });
    ledger.record(mention());
    ledger.close();
    const backup = fs.readdirSync(dir).find(name => name.includes('.corrupt-'));
    assert.equal(fs.readFileSync(path.join(dir, backup), 'utf8'), '{broken');
    assert.match(messages[0], /Could not read the server history/);
});

test('exports defuse spreadsheet formulas and carry a link', t => {
    const ledger = open(temporaryDir(t));
    ledger.record(mention({ channel: '=1+1', text: '@SUM(1) "quoted" play.aternos.me', vodId: '7', offset: 5 }));
    const csv = toCsv(ledger.query());
    assert.ok(csv.includes('"\'=1+1"'));
    assert.ok(csv.includes('"\'@SUM(1) ""quoted"" play.aternos.me"'));
    assert.ok(csv.includes('https://twitch.tv/videos/7?t=5s'));
    assert.equal(JSON.parse(toJson(ledger.query())).servers[0].address, 'play.aternos.me');
});

test('strips control characters and hidden text direction marks', t => {
    const ledger = open(temporaryDir(t));
    ledger.record(mention({ text: '\x1b[31mplay\u202e.aternos.me\x07', channel: 'a\x1b]0;x' }));
    const [{ text, channel }] = ledger.query()[0].sightings;
    assert.ok(!/[\x00-\x1f\u202e]/.test(text + channel));
});
