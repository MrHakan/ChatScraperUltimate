import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDetector } from '../src/addresses.js';

const detect = createDetector({ domains: ['aternos.me', 'exaroton.me'], keywords: ['aternos', 'exaroton'] });
const found = text => detect(text).addresses.map(({ address }) => address);

test('finds complete addresses with ports, punctuation and capitals', () => {
    assert.deepEqual(found('IP: (Play.Aternos.me:25565), play.aternos.me:25566! https://second.exaroton.me/path'), ['play.aternos.me', 'play.aternos.me:25566', 'second.exaroton.me']);
    assert.deepEqual(found('sunucu: kuzey-smp.aternos.me.'), ['kuzey-smp.aternos.me']);
});

test('rejects bare domains, lookalikes, invalid labels and impossible ports', () => {
    for (const text of ['aternos.me', 'evilaternos.me', 'play.aternos.me.evil.com', '-play.aternos.me', 'play.aternos.me:0', 'play.aternos.me:65536', 'play.aternos.me:123456', 'play.aternos.meow']) assert.deepEqual(found(text), [], text);
});

test('rebuilds addresses that were spelled out to get past link filters', () => {
    for (const text of ['harbor dot aternos dot me', 'harbor (dot) aternos (dot) me', 'harbor[.]aternos[.]me', 'harbor . aternos . me', 'harbor nokta aternos nokta me', 'harbor.aternos dot me', 'IP is Harbor .aternos .me now']) {
        assert.deepEqual(detect(text).addresses, [{ address: 'harbor.aternos.me', rebuilt: true }], text);
    }
    assert.deepEqual(found('harbor dot aternos dot me:4000'), ['harbor.aternos.me:4000']);
    assert.deepEqual(detect('harbor.aternos.me').addresses, [{ address: 'harbor.aternos.me', rebuilt: false }]);
});

test('does not mistake ordinary sentences for spelled out addresses', () => {
    for (const text of ['I use aternos. me too', 'just use aternos .me', 'ok. aternos. me and you', 'the dot on aternos', 'my aternos me']) assert.deepEqual(found(text), [], text);
});

test('reports keywords and changes its key with the search terms', () => {
    assert.equal(detect('Aternos is slow today').keyword, 'aternos');
    assert.equal(detect('hello').keyword, null);
    assert.notEqual(detect.key, createDetector({ domains: ['aternos.me'], keywords: [] }).key);
});

test('stays fast on hostile input', () => {
    const start = performance.now();
    for (const text of ['a.'.repeat(5000), `a${' '.repeat(5000)}.`, 'a-'.repeat(5000), 'a dot '.repeat(2000), '('.repeat(5000)]) detect(text);
    assert.ok(performance.now() - start < 250);
});
