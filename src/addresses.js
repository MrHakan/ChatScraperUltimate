import { createHash } from 'node:crypto';

const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const HOSTNAME = new RegExp(`(?<![a-z0-9_.-])((?:${LABEL}\\.)+[a-z]{2,63})(?::([0-9]+))?(?![a-z0-9_-])`, 'g');

// Many chats delete links, so people spell the dots out: "play dot aternos dot me",
// "play (.) aternos (.) me", "play . aternos . me". A dot that only has a space
// after it is ordinary punctuation ("I use aternos. me too") and never counts.
const DOT_WORDS = 'dot|nokta|punto|punkt|point|ponto|точка';
const SPELLED_DOT = `(?:\\.|\\s+\\.\\s*|\\s*[\\[({]\\s*(?:\\.|${DOT_WORDS})\\s*[\\])}]\\s*|\\s+(?:${DOT_WORDS})\\s+)`;

const DEFAULT_PORT = 25565;
const MAX_TEXT = 2000;

/** Host plus a nondefault port, or null when the port is impossible. */
function normalize(host, portText) {
    const port = portText ? Number(portText) : DEFAULT_PORT;
    if (host.length > 253 || port < 1 || port > 65535) return null;
    return port === DEFAULT_PORT ? host : `${host}:${port}`;
}

/**
 * Builds a detector for one set of domains and keywords.
 *
 * `detect(text)` returns `{ addresses: [{ address, rebuilt }], keyword }`.
 * `rebuilt` is true when the address was spelled out instead of written normally.
 */
export function createDetector({ domains, keywords }) {
    const suffixes = domains.map(domain => domain.toLowerCase());
    const words = keywords.map(word => word.toLowerCase());
    const spelled = suffixes.map(domain => ({
        domain,
        pattern: new RegExp(`(?<![a-z0-9_.-])(${LABEL})${domain.split('.').map(part => SPELLED_DOT + part).join('')}(?::([0-9]+))?(?![a-z0-9_-]|\\.[a-z0-9])`, 'g'),
    }));

    function detect(input) {
        const text = String(input ?? '').slice(0, MAX_TEXT).toLowerCase();
        const found = new Map();
        for (const [, host, port] of text.matchAll(HOSTNAME)) {
            if (!suffixes.some(suffix => host.endsWith(`.${suffix}`))) continue;
            const address = normalize(host, port);
            if (address) found.set(address, { address, rebuilt: false });
        }
        for (const { domain, pattern } of spelled) {
            for (const [, label, port] of text.matchAll(pattern)) {
                const address = normalize(`${label}.${domain}`, port);
                if (address && !found.has(address)) found.set(address, { address, rebuilt: true });
            }
        }
        return { addresses: [...found.values()], keyword: words.find(word => text.includes(word)) ?? null };
    }

    // Changes whenever previously read text would have to be read again.
    detect.key = createHash('sha1').update(JSON.stringify([suffixes, words])).digest('hex').slice(0, 12);
    return detect;
}
