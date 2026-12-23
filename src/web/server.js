import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toCsv, toJson } from '../ledger.js';
import { FILTERS } from '../shared/query.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' };
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const MAX_BODY = 64 * 1024;
// Generous, because the snapshot of a full history alone is about 15 MB.
const MAX_BACKLOG = 64 * 1024 * 1024;

const HEADERS = {
    // Pages show text written by strangers: nothing inline may ever run.
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cache-Control': 'no-cache',
};

class RequestError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}

/** The files that may be served. Anything not listed here does not exist. */
function collectFiles() {
    const files = new Map();
    for (const [folder, prefix] of [['public', '/'], ['public/fonts', '/fonts/'], ['../shared', '/shared/']]) {
        for (const entry of fs.readdirSync(path.join(HERE, folder), { withFileTypes: true })) {
            if (entry.isFile() && TYPES[path.extname(entry.name)]) files.set(prefix + entry.name, path.join(HERE, folder, entry.name));
        }
    }
    files.set('/', files.get('/index.html'));
    return files;
}

/**
 * Other websites can make a browser send requests to localhost. Refuse those:
 * the Host must be this machine, and changes must come from our own page.
 */
function guard(request) {
    const host = request.headers.host ?? '';
    if (!LOOPBACK.has(host.replace(/:\d+$/, ''))) throw new RequestError(403, 'This console only answers on localhost');
    if (request.method === 'GET' || request.method === 'HEAD') return;
    const { origin } = request.headers;
    if (origin && origin !== `http://${host}`) throw new RequestError(403, 'Requests from other sites are not accepted');
    if (!request.headers['content-type']?.startsWith('application/json')) throw new RequestError(415, 'Send application/json');
}

async function readBody(request) {
    const parts = [];
    let size = 0;
    for await (const part of request) {
        if ((size += part.length) > MAX_BODY) throw new RequestError(413, 'That is too much data');
        parts.push(part);
    }
    try { return JSON.parse(Buffer.concat(parts).toString() || '{}'); }
    catch { throw new RequestError(400, 'That is not valid JSON'); }
}

const EVENTS = ['server', 'removed', 'mention', 'log', 'source', 'channels', 'row', 'settings'];

/** Serves the web console and its API on the loopback interface only. */
export async function startWebServer(engine, { port }) {
    const files = collectFiles();
    const streams = new Set();

    const broadcast = (event, data) => {
        const text = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
        for (const response of streams) {
            // A tab that stopped reading reconnects and gets a fresh snapshot.
            if (response.writableLength > MAX_BACKLOG) response.destroy();
            else response.write(text);
        }
    };
    const listeners = EVENTS.map(event => [event, data => broadcast(event, data)]);
    for (const [event, listener] of listeners) engine.on(event, listener);
    const heartbeat = setInterval(() => { for (const response of streams) response.write(':\n\n'); }, 25_000).unref();

    async function api(request, response, url) {
        const [resource, name, action] = url.pathname.slice('/api/'.length).split('/').map(decodeURIComponent);
        const route = `${request.method} ${resource}`;
        if (route === 'GET events') {
            response.writeHead(200, { ...HEADERS, 'Content-Type': 'text/event-stream' });
            // The snapshot opens the stream, so nothing can fall between the two.
            response.write(`event: snapshot\ndata: ${JSON.stringify(engine.snapshot())}\n\n`);
            streams.add(response);
            response.on('close', () => streams.delete(response));
            return undefined;
        }
        if (route === 'GET export') {
            const csv = name === 'servers.csv';
            if (!csv && name !== 'servers.json') throw new RequestError(404, 'Nothing here');
            const filters = Object.fromEntries(Object.entries(FILTERS).map(([field, values]) => [field, url.searchParams.get(field)]).filter(([field, value]) => FILTERS[field].includes(value)));
            const servers = engine.ledger.query({ ...filters, search: url.searchParams.get('search') ?? '' });
            response.writeHead(200, { ...HEADERS, 'Content-Type': csv ? 'text/csv; charset=utf-8' : 'application/json', 'Content-Disposition': `attachment; filename="${name}"` });
            response.end(csv ? toCsv(servers) : toJson(servers));
            return undefined;
        }
        if (route === 'PATCH servers') return engine.updateServer(name, await readBody(request)) ?? missing();
        if (route === 'POST servers' && action === 'check') return await engine.checkServer(name) ?? missing();
        if (route === 'POST sources') return engine.control(name, (await readBody(request)).action);
        if (route === 'PATCH settings') return engine.updateSettings(await readBody(request));
        throw new RequestError(404, 'Nothing here');
    }

    const missing = () => { throw new RequestError(404, 'That server is not in the list'); };

    const server = http.createServer(async (request, response) => {
        try {
            guard(request);
            const url = new URL(request.url, 'http://localhost');
            if (url.pathname.startsWith('/api/')) {
                const result = await api(request, response, url);
                if (result === undefined) return;
                response.writeHead(200, { ...HEADERS, 'Content-Type': 'application/json' });
                response.end(JSON.stringify(result));
                return;
            }
            const file = files.get(url.pathname);
            if (!file || request.method !== 'GET') throw new RequestError(404, 'Nothing here');
            response.writeHead(200, { ...HEADERS, 'Content-Type': TYPES[path.extname(file)] });
            fs.createReadStream(file).pipe(response);
        } catch (error) {
            if (response.headersSent) { response.destroy(); return; }
            response.writeHead(error.status ?? 400, { ...HEADERS, 'Content-Type': 'application/json' });
            response.end(JSON.stringify({ error: error.message }));
        }
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', resolve);
    });

    return {
        url: `http://localhost:${server.address().port}`,
        async close() {
            clearInterval(heartbeat);
            for (const [event, listener] of listeners) engine.off(event, listener);
            for (const response of streams) response.end();
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
        },
    };
}
