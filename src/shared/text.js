// Shared by the engine, the terminal and the browser. Keep it free of Node APIs.

/** Removes ANSI sequences and control characters from text written by strangers. */
export function plain(value) {
    return String(value ?? '')
        .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
        .replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]+/g, ' ')
        .trim();
}

export const SOURCE_NAMES = { twitch: 'Twitch', kick: 'Kick' };

export const PLACES = {
    title: 'stream title',
    chat: 'chat',
    pinned: 'pinned message',
    replay: 'replay chat',
};

/** Splits `spruce.aternos.me:1234` into the part people chose and the rest. */
export function splitAddress(address) {
    const dot = address.indexOf('.');
    return [address.slice(0, dot), address.slice(dot)];
}

export function channelUrl(source, channel) {
    return source === 'twitch'
        ? `https://twitch.tv/${encodeURIComponent(channel)}`
        : `https://kick.com/${encodeURIComponent(channel.replaceAll('_', '-'))}`;
}

/** Links straight to the moment in a replay when we know it, else to the channel. */
export function sightingUrl(sighting) {
    if (sighting.vodId) {
        const at = Number.isFinite(sighting.offset) ? `?t=${Math.floor(sighting.offset)}s` : '';
        return `https://twitch.tv/videos/${encodeURIComponent(sighting.vodId)}${at}`;
    }
    return channelUrl(sighting.source, sighting.channel);
}

/** "now", "5m", "3h", "2d" */
export function ago(time, now = Date.now()) {
    const seconds = Math.max(0, (now - new Date(time).getTime()) / 1000);
    if (seconds < 60) return 'now';
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
    if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
    return `${Math.floor(seconds / 86400)}d`;
}

/** "4:12" until a future time, or null once it has passed. */
export function countdown(time, now = Date.now()) {
    const seconds = Math.ceil((new Date(time).getTime() - now) / 1000);
    if (!(seconds > 0)) return null;
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function plural(count, word) {
    return `${count.toLocaleString('en-US')} ${word}${count === 1 ? '' : 's'}`;
}

/** One line that says what a source is doing right now. */
export function describeSource(source, now = Date.now()) {
    if (source.state === 'stopped') return 'Stopped';
    if (source.error) {
        const retry = countdown(source.nextScanAt, now);
        return `${source.error}${retry ? `. Retrying in ${retry}` : ''}`;
    }
    const next = countdown(source.nextScanAt, now);
    const live = source.liveTarget ? `Listening to ${source.liveChats} of ${plural(source.liveTarget, 'live chat')}` : null;
    if (source.phase) return live && source.liveChats ? `${source.phase}, ${source.liveChats} live chats open` : source.phase;
    return [live, next && `${live ? 'next' : 'Next'} scan in ${next}`].filter(Boolean).join(', ') || 'Listening';
}

/** One line for the result of an on-demand server check. */
export function describeStatus(status) {
    if (!status) return 'Not checked yet';
    if (status.state === 'online') return `Online, ${status.players} of ${status.max} players${status.version ? `, ${status.version}` : ''}`;
    if (status.state === 'asleep') return 'Offline right now. The host answers, but the server is not running';
    return `No answer${status.reason ? `: ${status.reason}` : ''}`;
}
