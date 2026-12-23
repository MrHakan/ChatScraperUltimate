import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function temporaryDir(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csu-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

/** Resolves once `condition()` is truthy, or fails after a second. */
export async function until(condition, what = 'condition') {
    const deadline = Date.now() + 1000;
    for (;;) {
        const value = condition();
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
        await new Promise(resolve => setTimeout(resolve, 2));
    }
}

/** Settings as sources see them, without files. */
export const fakeSettings = (values = {}, secrets = {}) => ({
    secrets,
    get: key => ({ 'twitch.maxViewers': 10, 'twitch.languages': [], 'twitch.liveChats': 5, 'twitch.replays': 1, 'twitch.scanMinutes': 10, 'kick.maxViewers': null, 'kick.scanMinutes': 10, 'kick.categoryId': 10, ...values })[key],
});

export const mention = (changes = {}) => ({ source: 'twitch', channel: 'alice', place: 'chat', id: 'm1', at: '2026-01-02T10:00:00Z', text: 'join play.aternos.me', address: 'play.aternos.me', ...changes });
