// The waterfall gives every channel a fixed horizontal position, the way a
// station keeps its frequency: Twitch on the left half, Kick on the right.

export const BINS_PER_SOURCE = 96;
export const BINS = BINS_PER_SOURCE * 2;
export const MAX_LEVEL = 35;

export function binOf(source, channel) {
    let hash = 2166136261;
    for (let i = 0; i < channel.length; i++) hash = Math.imul(hash ^ channel.charCodeAt(i), 16777619);
    // FNV alone clusters short similar names, so mix the high bits down.
    hash ^= hash >>> 15;
    hash = Math.imul(hash, 2246822519);
    hash ^= hash >>> 13;
    return ((hash >>> 0) % BINS_PER_SOURCE) + (source === 'kick' ? BINS_PER_SOURCE : 0);
}

/** One character per bin, base 36, so a row is a short string on the wire. */
export const encodeLevels = levels => Array.from(levels, level => Math.min(MAX_LEVEL, level).toString(36)).join('');
export const decodeLevels = text => Array.from(text, digit => parseInt(digit, 36));

/** Message counts are heavy-tailed; this spreads them over 0..1 for display. */
export const intensity = level => Math.min(1, Math.log2(1 + level) / 3);
