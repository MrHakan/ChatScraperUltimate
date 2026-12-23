import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { startWebServer } from '../src/web/server.js';
import { testEngine } from './engine-fixture.js';

async function setup(t) {
    const { engine, hear } = testEngine(t);
    const web = await startWebServer(engine, { port: 0 });
    t.after(() => web.close());
    const { port } = new URL(web.url);
    /** A raw request, because fetch refuses to forge Host and Origin. */
    const request = (method, path, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
        const call = http.request({ host: '127.0.0.1', port, method, path, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers } }, response => {
            let text = '';
            response.on('data', part => { text += part; });
            response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text, json: () => JSON.parse(text) }));
        });
        call.on('error', reject);
        call.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body));
    });
    return { engine, hear, web, port, request };
}

test('serves the page and its modules, and nothing else', async t => {
    const { request } = await setup(t);
    const page = await request('GET', '/');
    assert.equal(page.status, 200);
    assert.match(page.headers['content-security-policy'], /default-src 'none'/);
    for (const [, file] of page.text.matchAll(/(?:src|href)="(\/[^"]+)"/g)) assert.equal((await request('GET', file)).status, 200, file);
    for (const file of ['/shared/query.js', '/shared/palette.js', '/waterfall.js']) assert.equal((await request('GET', file)).status, 200, file);
    for (const file of ['/server.js', '/../server.js', '/shared/../engine.js', '/%2e%2e/server.js', '/fonts/../../server.js', '/api/unknown']) assert.equal((await request('GET', file)).status, 404, file);
});

test('refuses other hosts and other sites', async t => {
    const { request, hear, engine, port } = await setup(t);
    hear({ text: 'play.aternos.me' });
    assert.equal((await request('GET', '/api/export/servers.json', { headers: { Host: 'evil.example' } })).status, 403);
    assert.equal((await request('GET', '/', { headers: { Host: 'localhost:9000' } })).status, 200);
    const body = { favorite: true };
    const path = '/api/servers/play.aternos.me';
    assert.equal((await request('PATCH', path, { body, headers: { Origin: 'https://evil.example' } })).status, 403);
    assert.equal((await request('PATCH', path, { body, headers: { Origin: 'http://localhost:1' } })).status, 403);
    assert.equal((await request('PATCH', path, { body: JSON.stringify(body), headers: { 'Content-Type': 'text/plain' } })).status, 415);
    assert.equal(engine.ledger.query()[0].favorite, false);
    assert.equal((await request('PATCH', path, { body, headers: { Origin: `http://127.0.0.1:${port}` } })).status, 200);
    assert.equal(engine.ledger.query()[0].favorite, true);
});

test('changes servers, sources and settings, and explains mistakes', async t => {
    const { request, hear, engine } = await setup(t);
    hear({ text: 'play.aternos.me' });
    assert.equal((await request('POST', '/api/servers/play.aternos.me/check', { body: {} })).json().status.state, 'online');
    assert.equal((await request('POST', '/api/servers/other.aternos.me/check', { body: {} })).status, 404);
    assert.equal((await request('POST', '/api/sources/kick', { body: { action: 'start' } })).json().state, 'running');
    assert.equal((await request('POST', '/api/sources/kick', { body: { action: 'explode' } })).status, 400);
    const refused = await request('PATCH', '/api/settings', { body: { values: { 'twitch.maxViewers': -1 } } });
    assert.deepEqual([refused.status, refused.json().error], [400, 'twitch.maxViewers must be a whole number from 0 to 10000000']);
    await request('PATCH', '/api/settings', { body: { values: { 'twitch.maxViewers': 50 }, secrets: { twitchClientSecret: 'hunter2' } } });
    assert.equal(engine.settings.get('twitch.maxViewers'), 50);
    assert.equal(engine.settings.secrets.twitchClientSecret, 'hunter2');
    assert.equal((await request('PATCH', '/api/settings', { body: '{broken' })).status, 400);
    assert.equal((await request('PATCH', '/api/settings', { body: `"${'x'.repeat(70_000)}"` })).status, 413);
});

test('exports the filtered list', async t => {
    const { request, hear } = await setup(t);
    hear({ text: 'one.aternos.me' });
    hear({ id: 'm2', text: 'two.exaroton.me', source: 'kick' });
    const csv = await request('GET', '/api/export/servers.csv?source=kick&sort=bogus');
    assert.match(csv.headers['content-disposition'], /servers\.csv/);
    assert.ok(csv.text.includes('two.exaroton.me') && !csv.text.includes('one.aternos.me'));
    assert.equal((await request('GET', '/api/export/servers.json?search=one')).json().servers.length, 1);
});

test('streams a snapshot first and then every change, without secrets', async t => {
    const { engine, hear, web } = await setup(t);
    engine.updateSettings({ secrets: { twitchClientSecret: 'hunter2' } });
    hear({ text: 'one.aternos.me' });
    const response = await fetch(`${web.url}/api/events`);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let text = '';
    const readUntil = async part => { while (!text.includes(part)) { const { value, done } = await reader.read(); if (done) throw new Error(`stream ended before ${part}`); text += value; } };
    await readUntil('one.aternos.me');
    assert.ok(text.startsWith('event: snapshot\n'));
    hear({ id: 'm2', text: 'two.aternos.me' });
    await readUntil('two.aternos.me');
    assert.match(text, /event: server\ndata: \{"server":\{"address":"two\.aternos\.me"/);
    assert.ok(!text.includes('hunter2') && !text.includes('"seen"'));
    await reader.cancel();
});

test('a full history does not make the browser reconnect forever', async t => {
    const { hear, web } = await setup(t);
    for (let i = 0; i < 2000; i++) for (let j = 0; j < 8; j++) hear({ id: `${i}-${j}`, channel: `c${j}`, text: `s${i}.aternos.me ${'x'.repeat(480)}` });
    const response = await fetch(`${web.url}/api/events`);
    const reader = response.body.getReader();
    await reader.read();
    // Everything is still queued when the next event arrives.
    hear({ id: 'last', text: 'last.aternos.me' });
    let size = 0;
    let tail = '';
    while (!tail.includes('last.aternos.me')) {
        const { value, done } = await reader.read();
        assert.ok(!done, 'the stream was cut off');
        size += value.length;
        tail = (tail + Buffer.from(value).toString()).slice(-4000);
    }
    assert.ok(size > 5_000_000);
    await reader.cancel();
});
