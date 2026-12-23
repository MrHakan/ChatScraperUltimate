import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { readJson, writeFileAtomic } from './files.js';

export const LANGUAGES = ['EN', 'ES', 'DE', 'FR', 'PT', 'RU', 'TR', 'PL', 'IT', 'NL', 'JA', 'KO', 'ZH', 'CS', 'SV', 'HU', 'AR', 'FI', 'DA', 'NO', 'UK', 'RO', 'EL', 'TH', 'ID', 'VI', 'OTHER'];

const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Drives validation, defaults and the settings form in the web console. */
export const SCHEMA = [
    { key: 'listen.domains', type: 'list', default: ['aternos.me', 'exaroton.me'], required: true, label: 'Server domains', help: 'An address counts when it ends in one of these.', accepts: v => DOMAIN.test(v), hint: 'a domain such as aternos.me' },
    { key: 'listen.keywords', type: 'list', default: ['aternos', 'exaroton'], label: 'Keywords', help: 'Messages with these words but no address appear under Mentions.' },
    { key: 'twitch.autoStart', type: 'boolean', default: true, label: 'Start when the app opens' },
    { key: 'twitch.maxViewers', type: 'integer', min: 0, max: 10_000_000, nullable: true, default: 10, label: 'Largest audience', help: 'Skip streams with more viewers. Leave empty for no limit.', unit: 'viewers' },
    { key: 'twitch.languages', type: 'list', upper: true, default: [], label: 'Stream languages', help: 'Two-letter codes such as TR, EN. Leave empty for all.', accepts: v => LANGUAGES.includes(v), hint: `one of ${LANGUAGES.join(', ')}` },
    { key: 'twitch.liveChats', type: 'integer', min: 0, max: 1000, default: 300, label: 'Live chats', help: 'How many chats to listen to at once, busiest first. 0 turns live chat off.', unit: 'chats' },
    { key: 'twitch.replays', type: 'integer', min: 0, max: 20, default: 1, label: 'Replays per channel', help: 'Recent recordings whose chat is read. 0 turns replays off.', unit: 'replays' },
    { key: 'twitch.scanMinutes', type: 'number', min: 1, max: 1440, default: 10, label: 'Look for streams every', unit: 'minutes' },
    { key: 'kick.autoStart', type: 'boolean', default: true, label: 'Start when the app opens' },
    { key: 'kick.maxViewers', type: 'integer', min: 0, max: 10_000_000, nullable: true, default: null, label: 'Largest audience', help: 'Skip streams with more viewers. Leave empty for no limit.', unit: 'viewers' },
    { key: 'kick.scanMinutes', type: 'number', min: 1, max: 1440, default: 10, label: 'Read chats every', unit: 'minutes' },
    { key: 'kick.categoryId', type: 'integer', min: 1, max: 1_000_000, default: 10, label: 'Category ID', help: '10 is Minecraft.' },
];

export const SECRETS = {
    twitchClientId: { file: 'twitch.env', name: 'TWITCH_CLIENT_ID', label: 'Twitch client ID' },
    twitchClientSecret: { file: 'twitch.env', name: 'TWITCH_CLIENT_SECRET', label: 'Twitch client secret' },
    twitchWebhook: { file: 'twitch.env', name: 'DISCORD_WEBHOOK', label: 'Discord webhook for Twitch finds' },
    kickWebhook: { file: 'kick.env', name: 'DISCORD_WEBHOOK_URL', label: 'Discord webhook for Kick finds' },
};

function check(field, value) {
    const fail = expected => { throw new Error(`${field.key} must be ${expected}`); };
    if (value === null && field.nullable) return null;
    if (field.type === 'boolean') return typeof value === 'boolean' ? value : fail('true or false');
    if (field.type === 'list') {
        if (!Array.isArray(value) || value.some(v => typeof v !== 'string')) fail('a list of words');
        const items = [...new Set(value.map(v => (field.upper ? v.trim().toUpperCase() : v.trim().toLowerCase()).replace(/^\./, '')).filter(Boolean))];
        if (field.required && !items.length) fail('a list with at least one entry');
        const bad = field.accepts && items.find(item => !field.accepts(item));
        return bad ? fail(`${field.hint}, not "${bad}"`) : items;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < field.min || value > field.max || (field.type === 'integer' && !Number.isInteger(value))) {
        fail(`a ${field.type === 'integer' ? 'whole number' : 'number'} from ${field.min} to ${field.max}`);
    }
    return value;
}

const read = (object, key) => key.split('.').reduce((o, part) => o?.[part], object);

/** Reads the per-source `config/app.json` of version 2. */
function fromLegacy(app) {
    const values = {};
    const merged = name => [...new Set([app.twitch?.[name], app.kick?.[name]].flat().filter(Boolean))];
    if (merged('targetDomains').length) values['listen.domains'] = merged('targetDomains');
    if (merged('keywords').length) values['listen.keywords'] = merged('keywords');
    const renamed = {
        'twitch.autoStart': app.twitch?.autoStart, 'twitch.maxViewers': app.twitch?.maxViewers, 'twitch.replays': app.twitch?.maxVODs, 'twitch.scanMinutes': app.twitch?.scanIntervalMinutes,
        'kick.autoStart': app.kick?.autoStart, 'kick.maxViewers': app.kick?.maxViewers, 'kick.scanMinutes': app.kick?.waitTimeMinutes, 'kick.categoryId': app.kick?.categoryId,
    };
    for (const field of SCHEMA) {
        const value = renamed[field.key];
        if (value === undefined || value === null) continue;
        // Old limits were wider, so pull numbers into range instead of refusing to start.
        values[field.key] = typeof value === 'number' ? Math.min(field.max, Math.max(field.min, value)) : value;
    }
    return values;
}

export class Settings {
    /** `memoryOnly` is for the demo: changes apply but are never written. */
    constructor({ dir, memoryOnly = false }) {
        this.dir = dir;
        this.memoryOnly = memoryOnly;
        this.values = Object.fromEntries(SCHEMA.map(field => [field.key, structuredClone(field.default)]));
        this.secrets = {};
    }

    load() {
        if (this.memoryOnly) return this;
        const current = readFile(path.join(this.dir, 'settings.json'));
        if (current !== undefined) {
            this.#apply(Object.fromEntries(SCHEMA.map(({ key }) => [key, read(current, key)]).filter(([, value]) => value !== undefined)), 'config/settings.json');
        } else {
            const legacy = readFile(path.join(this.dir, 'app.json'));
            if (legacy) this.#apply(fromLegacy(legacy), 'config/app.json');
        }
        for (const [key, { file, name }] of Object.entries(SECRETS)) {
            const value = this.#env(file)[name]?.trim();
            // Version 2 created files full of placeholders such as "your_client_id_here".
            if (value && !value.startsWith('your_')) this.secrets[key] = value;
        }
        return this;
    }

    #env(file) {
        const target = path.join(this.dir, file);
        return fs.existsSync(target) ? parseEnv(fs.readFileSync(target, 'utf8')) : {};
    }

    #apply(changes, origin) {
        const next = {};
        for (const [key, value] of Object.entries(changes)) {
            const field = SCHEMA.find(f => f.key === key);
            if (!field) throw new Error(`Unknown setting ${key}`);
            try { next[key] = check(field, value); } catch (error) { throw origin ? new Error(`${origin}: ${error.message}`) : error; }
        }
        Object.assign(this.values, next);
    }

    get(key) { return this.values[key]; }

    /** Validates everything first, so a bad value changes nothing. */
    update(changes) {
        this.#apply(changes);
        if (this.memoryOnly) return;
        const nested = {};
        for (const [key, value] of Object.entries(this.values)) {
            const [group, name] = key.split('.');
            (nested[group] ??= {})[name] = value;
        }
        writeFileAtomic(path.join(this.dir, 'settings.json'), `${JSON.stringify(nested, null, 2)}\n`);
    }

    setSecret(key, value) {
        const secret = SECRETS[key];
        if (!secret) throw new Error('Unknown credential');
        const text = String(value ?? '').trim();
        if (/[\r\n"'`\\]/.test(text)) throw new Error(`${secret.label} contains characters that do not belong in it`);
        if (key.endsWith('Webhook') && text && !/^https:\/\/(?:[a-z]+\.)?discord(?:app)?\.com\/api\/webhooks\//.test(text)) throw new Error(`${secret.label} must start with https://discord.com/api/webhooks/`);
        if (text) this.secrets[key] = text; else delete this.secrets[key];
        if (this.memoryOnly) return;
        const env = { ...this.#env(secret.file), [secret.name]: text };
        writeFileAtomic(path.join(this.dir, secret.file), `${Object.entries(env).map(([name, v]) => `${name}="${v}"`).join('\n')}\n`, 0o600);
    }

    /** Everything a form needs. Credentials are reported as set or not, never sent. */
    describe() {
        return {
            fields: SCHEMA.map(({ accepts, ...field }) => ({ ...field, value: this.values[field.key] })),
            secrets: Object.entries(SECRETS).map(([key, { label }]) => ({ key, label, isSet: key in this.secrets })),
        };
    }
}

function readFile(file) {
    try { return readJson(file); }
    catch (error) { throw new Error(`config/${path.basename(file)} is not valid JSON: ${error.message}`); }
}
