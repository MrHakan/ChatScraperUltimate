import { setTimeout as delay } from 'node:timers/promises';
import { requestJson } from './net.js';
import { PLACES, SOURCE_NAMES, channelUrl } from './shared/text.js';

const COLORS = { twitch: 0x9146ff, kick: 0x53fc18 };
const EMBEDS_PER_MESSAGE = 10;
const MAX_QUEUE = 500;

const embed = ({ address, foundAt, sighting }) => ({
    title: address,
    url: channelUrl(sighting.source, sighting.channel),
    description: sighting.text.slice(0, 1000),
    color: COLORS[sighting.source],
    footer: { text: `${sighting.channel} on ${SOURCE_NAMES[sighting.source]}, ${PLACES[sighting.place]}` },
    timestamp: foundAt,
});

/** Posts newly found servers to Discord, up to ten per message. */
export class Alerts {
    constructor({ webhookFor, log = () => {}, request = requestJson, settleMs = 1500 }) {
        Object.assign(this, { webhookFor, log, request, settleMs });
        this.queue = [];
    }

    #controller = new AbortController();
    #sending = null;

    announce(server) {
        const sighting = server.sightings[0];
        if (!this.webhookFor(sighting.source)) return;
        if (this.queue.length >= MAX_QUEUE) return this.log('warn', `Discord is too far behind, no alert for ${server.address}`);
        this.queue.push({ address: server.address, foundAt: server.foundAt, sighting: { ...sighting } });
        this.#sending ??= this.#drain().finally(() => { this.#sending = null; });
    }

    async #drain() {
        const { signal } = this.#controller;
        // The first scan finds many servers within seconds: let them gather.
        await delay(this.settleMs, undefined, { signal }).catch(() => {});
        while (this.queue.length && !signal.aborted) {
            const { source } = this.queue[0].sighting;
            const batch = this.queue.filter(item => item.sighting.source === source).slice(0, EMBEDS_PER_MESSAGE);
            this.queue = this.queue.filter(item => !batch.includes(item));
            const url = this.webhookFor(source);
            if (!url) continue;
            const names = batch.map(item => item.address).join(', ');
            try {
                await this.request(url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ allowed_mentions: { parse: [] }, embeds: batch.map(embed) }),
                }, { signal });
                this.log('info', `Told Discord about ${names}`);
            } catch (error) {
                if (!signal.aborted) this.log('warn', `Discord did not accept the alert for ${names}: ${error.message}`);
            }
        }
    }

    async stop() {
        this.#controller.abort();
        this.queue = [];
        await this.#sending;
    }
}
