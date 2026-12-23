import { Engine } from '../src/engine.js';
import { Source } from '../src/sources/source.js';
import { temporaryDir } from './helpers.js';

const isOnline = async () => ({ state: 'online', players: 1, max: 5, version: '', motd: '', checkedAt: new Date().toISOString() });

/** Sources that say only what a test makes them say. */
function silentSources() {
    return ['twitch', 'kick'].map(name => {
        const source = new Source(name);
        source.scan = async () => {};
        return source;
    });
}

/** An engine in a temporary folder that never uses the network. */
export function testEngine(t, options = {}) {
    const dir = temporaryDir(t);
    const engine = new Engine({ dataDir: dir, configDir: dir, check: isOnline, sources: silentSources, ...options }).open();
    t.after(() => engine.close());
    const hear = message => engine.sources[message.source ?? 'twitch'].say({ channel: 'alice', place: 'chat', id: 'm1', text: '', ...message });
    return { engine, dir, hear };
}
