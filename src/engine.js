import { EventEmitter } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Activity } from './activity.js';
import { createDetector } from './addresses.js';
import { Alerts } from './alerts.js';
import { Ledger, publicServer } from './ledger.js';
import { checkServer } from './minecraft.js';
import { Settings } from './settings.js';
import { plain } from './shared/text.js';
import { DemoSource, demoCheck } from './sources/demo.js';
import { KickSource } from './sources/kick.js';
import { TwitchSource } from './sources/twitch.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = path.join(ROOT, 'data');
export const CONFIG_DIR = path.join(ROOT, 'config');
export const HISTORY_FILE = 'discoveries.json';

const MAX_LOGS = 500;
const MAX_MENTIONS = 200;
const MAX_REMEMBERED = 50_000;

/**
 * The whole application without a face. The terminal, the web console and the
 * command line are all views of one Engine and change it only through the
 * methods below.
 *
 * Emits: `server` ({ server, isNew }), `removed` ([address]), `mention`, `log`,
 * `source` (status), `channels` ({ source, channels }), `row` (waterfall row)
 * and `settings`.
 */
export class Engine extends EventEmitter {
    constructor({ dataDir = DATA_DIR, configDir = CONFIG_DIR, demo = false, sources, check, alertRequest } = {}) {
        super();
        this.demo = demo;
        this.logs = [];
        this.mentions = [];
        this.channels = { twitch: [], kick: [] };
        this.log = this.log.bind(this);
        this.settings = new Settings({ dir: configDir, memoryOnly: demo });
        this.ledger = new Ledger({ file: demo ? null : path.join(dataDir, HISTORY_FILE), log: this.log });
        this.activity = new Activity();
        this.alerts = new Alerts({
            log: this.log, request: alertRequest,
            webhookFor: source => (demo ? undefined : this.settings.secrets[`${source}Webhook`]),
        });
        this.check = check ?? (demo ? demoCheck : checkServer);

        const options = { settings: this.settings, dataDir, log: this.log, detectorKey: () => this.detect.key };
        const list = sources?.(options) ?? (demo
            ? [new DemoSource('twitch', options), new DemoSource('kick', options)]
            : [new TwitchSource(options), new KickSource(options)]);
        this.sources = Object.fromEntries(list.map(source => [source.name, source]));
        this.counters = Object.fromEntries(list.map(source => [source.name, { read: 0, found: 0 }]));
    }

    #remembered = new Set();
    #checks = new Map();
    #closing = null;

    /** Loads settings and history. Throws when the settings are unusable. */
    open() {
        this.settings.load();
        this.detect = this.#createDetector();
        this.ledger.load();
        this.ledger.on('server', ({ server, isNew }) => {
            if (isNew) this.alerts.announce(server);
            this.emit('server', { server: publicServer(server), isNew });
        });
        this.ledger.on('removed', addresses => this.emit('removed', addresses));
        this.activity.on('row', row => this.emit('row', row));
        this.activity.start();
        for (const source of Object.values(this.sources)) {
            source.on('text', text => this.#hear(text));
            source.on('status', () => this.emit('source', this.sourceStatus(source.name)));
            source.on('channels', channels => {
                this.channels[source.name] = channels;
                this.emit('channels', { source: source.name, channels });
            });
        }
        return this;
    }

    autoStart() {
        for (const [name, source] of Object.entries(this.sources)) if (this.settings.get(`${name}.autoStart`)) source.start();
    }

    #createDetector() { return createDetector({ domains: this.settings.get('listen.domains'), keywords: this.settings.get('listen.keywords') }); }

    log(level, message, source = 'app') {
        const entry = { time: new Date().toISOString(), level, source, message: plain(message) };
        this.logs.push(entry);
        if (this.logs.length > MAX_LOGS) this.logs.shift();
        this.emit('log', entry);
    }

    /** True the first time a message is seen in this session. */
    #isFresh({ source, id }) {
        const key = `${source}:${id}`;
        if (this.#remembered.has(key)) return false;
        this.#remembered.add(key);
        if (this.#remembered.size > MAX_REMEMBERED) this.#remembered.delete(this.#remembered.values().next().value);
        return true;
    }

    /** Every title and chat message from every source passes through here. */
    #hear(message) {
        const fresh = this.#isFresh(message);
        const counter = this.counters[message.source];
        if (fresh) {
            counter.read++;
            this.activity.heard(message.source, message.channel);
        }
        const { addresses, keyword } = this.detect(message.text);
        for (const { address, rebuilt } of addresses) {
            const result = this.ledger.record({ ...message, address, rebuilt });
            if (!result) continue;
            if (result.isNew) counter.found++;
            if (fresh) this.activity.hit(message.source, message.channel, address);
        }
        if (fresh && keyword && !addresses.length) {
            const mention = { source: message.source, channel: plain(message.channel), place: message.place, text: plain(message.text).slice(0, 500), at: new Date(message.at ?? Date.now()).toISOString(), keyword };
            this.mentions.push(mention);
            if (this.mentions.length > MAX_MENTIONS) this.mentions.shift();
            this.emit('mention', mention);
        }
    }

    sourceStatus(name) { return { ...this.sources[name].status, ...this.counters[name] }; }

    async control(name, action) {
        const source = this.sources[name];
        if (!source) throw new Error(`Unknown source ${name}`);
        if (action === 'start') source.start();
        else if (action === 'stop') await source.stop();
        else if (action === 'scan') source.scanNow();
        else throw new Error(`Unknown action ${action}`);
        return this.sourceStatus(name);
    }

    updateSettings({ values = {}, secrets = {} }) {
        this.settings.update(values);
        for (const [key, value] of Object.entries(secrets)) this.settings.setSecret(key, value);
        this.detect = this.#createDetector();
        this.emit('settings', this.settings.describe());
        const touched = Object.keys(values).map(key => key.split('.')[0]);
        // Apply now instead of after the current wait.
        for (const [name, source] of Object.entries(this.sources)) if (touched.includes(name) || touched.includes('listen')) source.scanNow();
        return this.settings.describe();
    }

    /** Changes `favorite`, `archived` or `unread`. Null when the address is unknown. */
    updateServer(address, { favorite, archived, unread }) {
        const server = this.ledger.update(address, { favorite, archived, unread });
        return server && publicServer(server);
    }

    /** Asks one server for its status. Repeated requests share one answer. */
    async checkServer(address) {
        if (!this.ledger.servers.has(address)) return null;
        if (!this.#checks.has(address)) this.#checks.set(address, this.check(address).finally(() => this.#checks.delete(address)));
        const server = this.ledger.update(address, { status: await this.#checks.get(address) });
        return server && publicServer(server);
    }

    /** Everything a view needs to draw itself from nothing. */
    snapshot() {
        return {
            demo: this.demo,
            servers: [...this.ledger.servers.values()].map(publicServer),
            mentions: this.mentions, logs: this.logs, channels: this.channels,
            sources: Object.keys(this.sources).map(name => this.sourceStatus(name)),
            rows: this.activity.history, settings: this.settings.describe(),
        };
    }

    close() {
        this.#closing ??= (async () => {
            this.activity.stop();
            await Promise.allSettled([...Object.values(this.sources).map(source => source.stop()), this.alerts.stop()]);
            this.ledger.close();
        })();
        return this.#closing;
    }
}
