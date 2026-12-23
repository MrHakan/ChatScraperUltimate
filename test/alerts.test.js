import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Alerts } from '../src/alerts.js';
import { until } from './helpers.js';

const server = (address, source = 'twitch') => ({ address, foundAt: '2026-01-01T00:00:00Z', sightings: [{ source, channel: 'alice', place: 'chat', text: `@everyone ${address}` }] });

function setup(options = {}) {
    const sent = [];
    const logs = [];
    const alerts = new Alerts({ settleMs: 5, webhookFor: source => ({ twitch: 'https://discord.com/api/webhooks/t' })[source], log: (level, message) => logs.push(message), request: async (url, { body }) => { sent.push(JSON.parse(body)); }, ...options });
    return { alerts, sent, logs };
}

test('groups finds into messages of ten and never pings anyone', async () => {
    const { alerts, sent } = setup();
    for (let i = 0; i < 23; i++) alerts.announce(server(`s${i}.aternos.me`));
    await until(() => sent.length === 3, 'three messages');
    assert.deepEqual(sent.map(message => message.embeds.length), [10, 10, 3]);
    assert.ok(sent.every(message => message.allowed_mentions.parse.length === 0));
    assert.equal(sent[0].embeds[0].title, 's0.aternos.me');
});

test('stays quiet without a webhook and keeps going after a refusal', async () => {
    let refuse = true;
    const sent = [];
    const { alerts, logs } = setup({ request: async () => { if (refuse) throw new Error('HTTP 404'); sent.push(1); } });
    alerts.announce(server('kick.aternos.me', 'kick'));
    assert.equal(alerts.queue.length, 0);
    alerts.announce(server('a.aternos.me'));
    await until(() => logs.length);
    assert.match(logs[0], /did not accept the alert for a\.aternos\.me: HTTP 404/);
    refuse = false;
    await until(() => { alerts.announce(server('b.aternos.me')); return sent.length; });
    await alerts.stop();
});
