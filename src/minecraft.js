import dns from 'node:dns/promises';
import net from 'node:net';
import { plain } from './shared/text.js';

const MAX_REPLY = 256 * 1024;

// The address comes from a stranger's message, so never let it reach into the
// local network of whoever runs this.
const PRIVATE = new net.BlockList();
for (const [address, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 3]]) PRIVATE.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) PRIVATE.addSubnet(address, prefix, 'ipv6');

function varint(value) {
    const bytes = [];
    let rest = value >>> 0;
    do {
        const byte = rest & 0x7f;
        rest >>>= 7;
        bytes.push(rest ? byte | 0x80 : byte);
    } while (rest);
    return Buffer.from(bytes);
}

/** Returns [value, next offset], or null when more bytes are needed. */
function readVarint(buffer, offset) {
    let value = 0;
    for (let i = 0; i < 5; i++) {
        if (offset + i >= buffer.length) return null;
        const byte = buffer[offset + i];
        value |= (byte & 0x7f) << (7 * i);
        if (!(byte & 0x80)) return [value >>> 0, offset + i + 1];
    }
    throw new Error('unreadable reply');
}

const packet = (...parts) => {
    const body = Buffer.concat(parts);
    return Buffer.concat([varint(body.length), body]);
};

function statusRequest(host, port) {
    const name = Buffer.from(host);
    const portBytes = Buffer.alloc(2);
    portBytes.writeUInt16BE(port);
    // Protocol version -1 means "just asking", next state 1 means "status".
    return Buffer.concat([packet(varint(0), varint(-1), varint(name.length), name, portBytes, varint(1)), packet(varint(0))]);
}

/** The status document once the whole reply has arrived, else null. */
function parseReply(buffer) {
    const length = readVarint(buffer, 0);
    if (!length) return null;
    if (length[0] > MAX_REPLY) throw new Error('unreadable reply');
    if (buffer.length < length[1] + length[0]) return null;
    const id = readVarint(buffer, length[1]);
    const size = readVarint(buffer, id[1]);
    return JSON.parse(buffer.toString('utf8', size[1], size[1] + size[0]));
}

function flatten(part) {
    if (typeof part === 'string') return part;
    if (Array.isArray(part)) return part.map(flatten).join('');
    return `${part?.text ?? ''}${(part?.extra ?? []).map(flatten).join('')}`;
}

const clean = value => plain(flatten(value).replace(/§./g, '')).replace(/\s+/g, ' ').slice(0, 200);

/** Free hosts answer for servers that are not running and say so in the reply. */
export function interpret(reply) {
    const version = clean(reply?.version?.name ?? '');
    const motd = clean(reply?.description ?? '');
    const max = Number(reply?.players?.max) || 0;
    const players = Number(reply?.players?.online) || 0;
    const asleep = /\b(?:offline|starting|not found|sleeping)\b/i.test(version) || (players === 0 && /\bserver (?:is|was) (?:currently )?(?:offline|starting|not found|sleeping)\b/i.test(motd));
    return { state: asleep ? 'asleep' : 'online', players, max, version, motd };
}

function ask({ target, port, host, timeoutMs }) {
    return new Promise((resolve, reject) => {
        const socket = net.connect({ host: target, port });
        const timer = setTimeout(() => socket.destroy(new Error('timed out')), timeoutMs);
        let received = Buffer.alloc(0);
        socket.on('connect', () => socket.write(statusRequest(host, port)));
        socket.on('data', data => {
            received = Buffer.concat([received, data]);
            try {
                const reply = received.length > MAX_REPLY ? {} : parseReply(received);
                if (reply) { resolve(reply); socket.destroy(); }
            } catch { socket.destroy(new Error('unreadable reply')); }
        });
        socket.on('error', reject);
        socket.on('close', () => { clearTimeout(timer); reject(new Error('closed the connection')); });
    });
}

const REASONS = { ENOTFOUND: 'the address does not exist', ENODATA: 'the address does not exist', ECONNREFUSED: 'connection refused', EHOSTUNREACH: 'unreachable', ENETUNREACH: 'unreachable' };

/**
 * Asks one Java Edition server for its status, the same request the game makes
 * when it shows your server list. Runs only when someone asks about a server.
 */
export async function checkServer(address, { timeoutMs = 6000, resolver = dns, allowPrivate = false } = {}) {
    const checkedAt = new Date().toISOString();
    try {
        const [host, portText] = address.split(':');
        let target = host;
        let port = Number(portText) || 25565;
        if (!portText) {
            const [record] = await resolver.resolveSrv(`_minecraft._tcp.${host}`).catch(() => []);
            if (record) { target = record.name; port = record.port; }
        }
        const { address: ip, family } = await resolver.lookup(target);
        if (!allowPrivate && PRIVATE.check(ip, family === 6 ? 'ipv6' : 'ipv4')) throw new Error('the address points into a private network');
        return { ...interpret(await ask({ target: ip, port, host, timeoutMs })), checkedAt };
    } catch (error) {
        return { state: 'unreachable', reason: REASONS[error.code] ?? error.message, checkedAt };
    }
}
