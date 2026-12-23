import assert from 'node:assert/strict';
import net from 'node:net';
import { test } from 'node:test';
import { checkServer, interpret } from '../src/minecraft.js';

function varint(value) {
    const bytes = [];
    do { bytes.push((value & 0x7f) | (value > 0x7f ? 0x80 : 0)); value >>>= 7; } while (value);
    return Buffer.from(bytes);
}

/** A Minecraft server that knows only the status request. */
async function fakeServer(t, reply) {
    const requests = [];
    const server = net.createServer(socket => {
        socket.on('error', () => {});
        socket.on('data', data => {
            requests.push(data);
            if (typeof reply === 'function') { reply(socket); return; }
            const json = Buffer.from(JSON.stringify(reply));
            const body = Buffer.concat([varint(0), varint(json.length), json]);
            const packet = Buffer.concat([varint(body.length), body]);
            // Split it the way real networks do.
            socket.write(packet.subarray(0, 1));
            setTimeout(() => socket.write(packet.subarray(1)), 3);
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const { port } = server.address();
    const resolver = { resolveSrv: async name => (name === '_minecraft._tcp.play.example.net' ? [{ name: 'target.example.net', port }] : Promise.reject(new Error('ENODATA'))), lookup: async () => ({ address: '127.0.0.1', family: 4 }) };
    return { port, requests, options: { resolver, allowPrivate: true, timeoutMs: 300 } };
}

test('follows the SRV record, sends a valid handshake and reads the answer', async t => {
    const { port, requests, options } = await fakeServer(t, { version: { name: 'Paper 1.21' }, players: { online: 3, max: 20 }, description: { text: '§aHello ', extra: ['wor', { text: 'ld' }] }, favicon: 'x'.repeat(9000) });
    const { checkedAt, ...status } = await checkServer('play.example.net', options);
    assert.deepEqual(status, { state: 'online', players: 3, max: 20, version: 'Paper 1.21', motd: 'Hello world' });
    assert.ok(Date.parse(checkedAt));
    const host = Buffer.from('play.example.net');
    const portBytes = Buffer.from([port >> 8, port & 255]);
    assert.ok(requests[0].includes(Buffer.concat([Buffer.from([host.length]), host, portBytes, Buffer.from([1, 1, 0])])));
});

test('recognizes hosts that answer for servers that are not running', () => {
    assert.equal(interpret({ version: { name: '§4● Offline' }, players: { online: 0, max: 0 }, description: 'Sleeping' }).state, 'asleep');
    assert.equal(interpret({ version: { name: '1.21' }, players: { online: 0, max: 20 }, description: { text: 'This server is offline.' } }).state, 'asleep');
    assert.equal(interpret({ version: { name: '1.21' }, players: { online: 2, max: 20 }, description: 'Offline mode allowed' }).state, 'online');
    assert.equal(interpret(null).state, 'online');
});

test('explains silence, nonsense and refused connections', async t => {
    const reason = async reply => { const { port, options } = await fakeServer(t, reply); return (await checkServer(`a.example.net:${port}`, options)).reason; };
    assert.equal(await reason(() => {}), 'timed out');
    assert.equal(await reason(socket => socket.write(Buffer.alloc(20, 0xff))), 'unreadable reply');
    assert.equal(await reason(socket => socket.end()), 'closed the connection');
});

test('refuses to be pointed at the local network', async () => {
    for (const [address, family] of [['127.0.0.1', 4], ['192.168.1.1', 4], ['169.254.169.254', 4], ['::1', 6], ['fd00::1', 6]]) {
        const status = await checkServer('a.example.net:80', { resolver: { lookup: async () => ({ address, family }) } });
        assert.match(status.reason, /private network/, address);
    }
});
