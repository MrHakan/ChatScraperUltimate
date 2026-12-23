import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { Settings } from '../src/settings.js';
import { temporaryDir } from './helpers.js';

const write = (dir, name, content) => fs.writeFileSync(path.join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));

test('starts with defaults and writes nothing until something changes', t => {
    const dir = temporaryDir(t);
    const settings = new Settings({ dir }).load();
    assert.deepEqual(settings.get('listen.domains'), ['aternos.me', 'exaroton.me']);
    assert.deepEqual(fs.readdirSync(dir), []);
    settings.update({ 'twitch.maxViewers': null, 'listen.domains': [' .Example.NET ', 'example.net'] });
    const reopened = new Settings({ dir }).load();
    assert.equal(reopened.get('twitch.maxViewers'), null);
    assert.deepEqual(reopened.get('listen.domains'), ['example.net']);
});

test('one bad value changes nothing', t => {
    const dir = temporaryDir(t);
    const settings = new Settings({ dir }).load();
    assert.throws(() => settings.update({ 'kick.scanMinutes': 5, 'twitch.replays': 99 }), /twitch\.replays must be a whole number from 0 to 20/);
    assert.throws(() => settings.update({ 'listen.domains': ['nonsense'] }), /not "nonsense"/);
    assert.throws(() => settings.update({ 'listen.domains': [] }), /at least one/);
    assert.throws(() => settings.update({ 'twitch.languages': ['XX'] }), /one of EN/);
    assert.throws(() => settings.update({ __proto__: null, 'constructor.x': 1 }), /Unknown setting/);
    assert.equal(settings.get('kick.scanMinutes'), 10);
    assert.deepEqual(fs.readdirSync(dir), []);
});

test('reads the configuration of version 2', t => {
    const dir = temporaryDir(t);
    write(dir, 'app.json', {
        twitch: { keywords: ['aternos'], targetDomains: ['aternos.me'], maxViewers: 25, maxVODs: 50, scanIntervalMinutes: 0.1, autoStart: false, maxDownloads: 3 },
        kick: { keywords: ['minehut'], targetDomains: ['aternos.me', 'minehut.gg'], waitTimeMinutes: 7, categoryId: 10, headless: true },
    });
    const settings = new Settings({ dir }).load();
    assert.deepEqual(settings.get('listen.domains'), ['aternos.me', 'minehut.gg']);
    assert.deepEqual(settings.get('listen.keywords'), ['aternos', 'minehut']);
    assert.deepEqual(['twitch.maxViewers', 'twitch.replays', 'twitch.scanMinutes', 'twitch.autoStart', 'kick.scanMinutes'].map(key => settings.get(key)), [25, 20, 1, false, 7]);
});

test('names the file and the setting when the configuration is wrong', t => {
    const dir = temporaryDir(t);
    write(dir, 'settings.json', '{broken');
    assert.throws(() => new Settings({ dir }).load(), /config\/settings\.json is not valid JSON/);
    write(dir, 'settings.json', { twitch: { maxViewers: 'ten' } });
    assert.throws(() => new Settings({ dir }).load(), /config\/settings\.json: twitch\.maxViewers/);
});

test('credentials are read, saved privately and never described', t => {
    const dir = temporaryDir(t);
    write(dir, 'twitch.env', 'TWITCH_CLIENT_ID=your_client_id_here\nTWITCH_CLIENT_SECRET=s3cret\nEXTRA=kept\n');
    const settings = new Settings({ dir }).load();
    assert.deepEqual(settings.secrets, { twitchClientSecret: 's3cret' });
    settings.setSecret('twitchClientId', 'abc');
    settings.setSecret('kickWebhook', 'https://discord.com/api/webhooks/1/x');
    assert.throws(() => settings.setSecret('kickWebhook', 'http://evil.example/'), /must start with/);
    assert.throws(() => settings.setSecret('twitchClientId', 'a"\nX=1'), /do not belong/);
    assert.equal(fs.statSync(path.join(dir, 'twitch.env')).mode & 0o777, 0o600);
    assert.match(fs.readFileSync(path.join(dir, 'twitch.env'), 'utf8'), /EXTRA="kept"/);
    assert.deepEqual(new Settings({ dir }).load().secrets, { twitchClientId: 'abc', twitchClientSecret: 's3cret', kickWebhook: 'https://discord.com/api/webhooks/1/x' });
    assert.ok(!/s3cret|webhooks\/1/.test(JSON.stringify(settings.describe())));
    settings.setSecret('twitchClientSecret', '');
    assert.ok(!('twitchClientSecret' in settings.secrets));
});
