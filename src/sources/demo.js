import { setTimeout as delay } from 'node:timers/promises';
import { Source } from './source.js';

const FIRST = ['north', 'red', 'tiny', 'coast', 'pixel', 'moss', 'lantern', 'copper', 'quiet', 'birch', 'amber', 'deep', 'cozy', 'late', 'paper', 'velvet'];
const SECOND = ['bound', 'stone_lab', 'craft', 'line', 'pilot', 'creeper', 'keeper', 'golem', 'night', 'miner', 'fox', 'dark', 'corner', 'shift', 'crane'];

const SMALL_TALK = [
    'hello everyone', 'nice base', 'lol', 'how do you make that farm', 'watch out behind you', 'gg', 'what shader is that', 'selam', 'hola a todos',
    'that creeper came out of nowhere', 'is this survival or creative', 'good evening', 'love the roof', 'merhaba nasılsın', 'can you show the coords', 'finally diamonds',
];

const FINDS = [
    ['spruce.aternos.me', 'title', 'Community survival day 12, join us at spruce.aternos.me'],
    ['lantern.exaroton.me', 'chat', 'build night starts now, IP is lantern.exaroton.me:25566'],
    ['meadow.aternos.me', 'chat', 'new world for viewers: meadow.aternos.me'],
    ['harborcraft.aternos.me', 'chat', 'links get deleted here so: harborcraft dot aternos dot me'],
    ['spruce.aternos.me', 'pinned', 'Server IP: spruce.aternos.me (1.21, no mods)'],
    ['oldmill.exaroton.me', 'chat', 'who wants to help on oldmill.exaroton.me, we need builders'],
    ['kuzeysmp.aternos.me', 'chat', 'sunucu açık arkadaşlar kuzeysmp.aternos.me bekliyorum'],
    ['blockparty.aternos.me', 'title', 'Minigames with chat! blockparty.aternos.me'],
    ['meadow.aternos.me', 'chat', 'meadow.aternos.me is still open for the next hour'],
    ['tidepool.aternos.me', 'chat', 'el servidor es tidepool.aternos.me:41822'],
    ['fernhollow.exaroton.me', 'chat', 'fernhollow.exaroton.me whitelist is off tonight'],
];

const MENTIONS = [
    'why is aternos taking so long to start', 'the aternos queue is 5 minutes again', 'should I move from aternos to exaroton?', 'exaroton credits ran out rip',
];

const pick = items => items[Math.floor(Math.random() * items.length)];
let nextId = 0;

/** Invented streams, so every screen can be explored without touching a network. */
export class DemoSource extends Source {
    constructor(name, { log }) {
        super(name, { log });
        const offset = name === 'kick' ? 7 : 0;
        this.names = FIRST.flatMap((first, i) => SECOND.filter((_, j) => (i + j) % 2 === (offset ? 0 : 1)).map(second => first + second));
        this.next = offset;
    }

    async scan(signal) {
        const busy = this.names.slice().sort(() => Math.random() - 0.5);
        this.set({ channels: this.names.length, phase: 'Inventing streams' });
        this.emit('channels', this.names);
        for (const channel of this.names) this.#say(channel, 'title', pick(SMALL_TALK));
        if (!this.started) this.#backfill();
        this.started = true;
        this.set({ phase: null, liveTarget: this.names.length });
        for (let second = 0; ; second++) {
            this.set({ liveChats: Math.min(this.names.length, (second + 1) * 20) });
            for (let i = Math.floor(Math.random() * 7); i > 0; i--) {
                // Squaring makes a few channels chatty and most of them quiet.
                const channel = busy[Math.floor(Math.random() ** 3 * busy.length)];
                this.#say(channel, 'chat', pick(SMALL_TALK));
            }
            if (Math.random() < 0.04) this.#say(pick(this.names), 'chat', pick(MENTIONS));
            if (second % 9 === (this.name === 'kick' ? 5 : 1)) this.#sayFind(Date.now());
            await delay(1000, undefined, { signal });
        }
    }

    #backfill() {
        const now = Date.now();
        for (const minutes of [260, 145, 38, 12]) this.#sayFind(now - minutes * 60_000);
    }

    #sayFind(at) {
        const [, place, text] = FINDS[this.next];
        this.next = (this.next + 1) % FINDS.length;
        this.#say(this.names[(this.next * 13) % this.names.length], place, text, at);
    }

    #say(channel, place, text, at = Date.now()) {
        this.say({ channel, place, text, at, id: `demo-${nextId++}`, viewers: 1 + (channel.length * 7) % 10 });
    }
}

/** Made-up answers for the demo, always the same for one address. */
export async function demoCheck(address) {
    await delay(400);
    const checkedAt = new Date().toISOString();
    const roll = [...address].reduce((sum, letter) => sum + letter.charCodeAt(0), 0) % 4;
    if (roll === 3) return { state: 'asleep', players: 0, max: 20, version: '', motd: 'This server is offline', checkedAt };
    return { state: 'online', players: roll * 3 + 1, max: 20, version: 'Paper 1.21.4', motd: 'A Minecraft Server', checkedAt };
}
