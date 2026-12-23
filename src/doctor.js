import { CONFIG_DIR } from './engine.js';
import { requestJson } from './net.js';
import { Settings } from './settings.js';
import { TwitchApi } from './sources/twitch-api.js';
import { TwitchChat } from './sources/twitch-chat.js';

const TIMEOUT = 20_000;

function hearChat(channels, signal) {
    return new Promise((resolve, reject) => {
        const chat = new TwitchChat();
        const finish = (settle, value) => { chat.close(); settle(value); };
        signal.addEventListener('abort', () => finish(reject, new Error('no connection within 20 seconds')), { once: true });
        chat.on('status', ({ joined }) => { if (joined) finish(resolve, `joined ${joined} chats`); });
        chat.tune(channels);
    });
}

/**
 * Tries each public service once. Twitch and Kick change their sites without
 * notice; this says exactly which part stopped working.
 */
export async function runDoctor({ write = text => process.stdout.write(text) } = {}) {
    let failures = 0;
    async function step(name, test) {
        write(`${name.padEnd(28)}`);
        try {
            write(`ok      ${await test(AbortSignal.timeout(TIMEOUT))}\n`);
        } catch (error) {
            failures++;
            write(`FAILED  ${error.message}\n`);
        }
    }

    await step('Settings', () => {
        const settings = new Settings({ dir: CONFIG_DIR }).load();
        return `listening for ${settings.get('listen.domains').join(', ')}`;
    });

    const api = new TwitchApi();
    let streams = [];
    await step('Twitch stream list', async signal => {
        streams = (await api.listStreams({}, signal)).sort((a, b) => b.viewers - a.viewers);
        if (!streams.length) throw new Error('the list is empty');
        return `${streams.length} Minecraft streams`;
    });
    await step('Twitch live chat', signal => hearChat(streams.slice(0, 5).map(stream => stream.channel), signal));
    await step('Twitch replay chat', async signal => {
        const replays = await api.listReplays(streams.slice(0, 30).map(stream => stream.channel), 1, signal);
        if (!replays.length) throw new Error('no replays to test with');
        const [first] = await api.readReplays([{ vodId: replays[0].vodId, offset: 0 }], signal);
        if (first.failed) throw new Error(first.failed);
        if (!first.more) return `read ${first.messages.length} messages`;
        // The second page is where a change on Twitch's side shows first.
        const [second] = await api.readReplays([{ vodId: replays[0].vodId, offset: first.messages.at(-1).offset }], signal);
        if (second.failed) throw new Error(`second page: ${second.failed}`);
        return `read ${new Set([...first.messages, ...second.messages].map(message => message.id)).size} messages over two pages`;
    });

    let kickStream;
    await step('Kick stream list', async signal => {
        const answer = await requestJson('https://web.kick.com/api/v1/livestreams?limit=100&sort=viewer_count_asc&category_id=10', {}, { signal });
        const listed = answer.data.livestreams;
        [kickStream] = listed;
        if (!kickStream) throw new Error('the list is empty');
        return `${listed.length} streams on the first page`;
    });
    await step('Kick chat history', async signal => {
        if (!kickStream) throw new Error('skipped, there is no stream to test with');
        const answer = await requestJson(`https://web.kick.com/api/v1/chat/${kickStream.channel.id}/history`, {}, { signal });
        return `read ${answer.data.messages.length} messages`;
    });

    write(failures ? `\n${failures} of 6 checks failed.\n` : '\nEverything works.\n');
    return failures ? 1 : 0;
}
