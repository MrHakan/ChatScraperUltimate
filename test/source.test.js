import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HttpError, forEachLimit, requestJson } from '../src/net.js';
import { Source } from '../src/sources/source.js';
import { until } from './helpers.js';

class Counting extends Source {
    constructor(scan = () => {}) { super('twitch'); this.scans = 0; this.active = 0; this.most = 0; this.body = scan; }
    async scan(signal) {
        this.scans++;
        this.most = Math.max(this.most, ++this.active);
        try { await this.body(signal); } finally { this.active--; }
    }
}

test('never runs two scans at once, however often it is started and stopped', async () => {
    const source = new Counting(() => new Promise(resolve => setTimeout(resolve, 3)));
    for (let i = 0; i < 5; i++) { source.start(); source.start(); await source.stop(); }
    assert.equal(source.most, 1);
    assert.equal(source.scans, 5);
    assert.equal(source.status.state, 'stopped');
});

test('stopping ends the wait between scans at once', async () => {
    const source = new Counting();
    source.start();
    await until(() => source.status.nextScanAt);
    const start = performance.now();
    await source.stop();
    assert.ok(performance.now() - start < 50);
    await source.stop();
});

test('scan now skips the wait', async () => {
    const source = new Counting();
    source.start();
    await until(() => source.status.nextScanAt);
    source.scanNow();
    await until(() => source.scans === 2, 'the second scan');
    await source.stop();
});

test('a scan with more to read continues without waiting', async () => {
    const source = new Counting();
    source.scan = async () => ({ again: ++source.scans < 3 });
    source.start();
    await until(() => source.status.nextScanAt);
    assert.equal(source.scans, 3);
    await source.stop();
});

test('scan now restarts a scan that is still running', async () => {
    const source = new Counting(signal => new Promise((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); }));
    source.start();
    await until(() => source.active);
    source.scanNow();
    await until(() => source.scans === 2 && source.active === 1, 'the restarted scan');
    assert.deepEqual([source.most, source.status.error], [1, null]);
    await source.stop();
});

test('a failed scan is reported and retried soon', async () => {
    let isBroken = true;
    const source = new Counting(() => { if (isBroken) throw new Error('no route'); });
    source.start();
    await until(() => source.status.error);
    assert.equal(source.status.state, 'running');
    assert.ok(Date.parse(source.status.nextScanAt) - Date.now() < 31_000);
    isBroken = false;
    source.scanNow();
    await until(() => !source.status.error, 'recovery');
    await source.stop();
});

test('requests retry temporary failures only, and cancel while waiting', async () => {
    let attempts = 0;
    const flaky = async () => (++attempts === 1 ? new Response('', { status: 503, headers: { 'Retry-After': '0' } }) : Response.json({ ok: true }));
    assert.deepEqual(await requestJson('https://x.invalid', {}, { fetchImpl: flaky }), { ok: true });
    await assert.rejects(requestJson('https://x.invalid', {}, { fetchImpl: async () => new Response('secret=1', { status: 400 }) }), error => error instanceof HttpError && error.message === 'HTTP 400');
    const controller = new AbortController();
    const waiting = requestJson('https://x.invalid', {}, { signal: controller.signal, fetchImpl: async () => new Response('', { status: 429, headers: { 'Retry-After': '30' } }) });
    controller.abort();
    await assert.rejects(waiting);
});

test('limits parallel work', async () => {
    let active = 0;
    let most = 0;
    const done = [];
    await forEachLimit([1, 2, 3, 4, 5, 6, 7], 3, async item => { most = Math.max(most, ++active); await new Promise(setImmediate); active--; done.push(item); });
    assert.deepEqual([most, done.length], [3, 7]);
});
