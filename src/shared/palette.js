// Colors of the deep dark, home of the sculk sensor: the Minecraft block that
// listens. The browser repeats the first group as CSS variables in style.css.

export const COLORS = {
    ground: 0x04181d, panel: 0x082329, line: 0x1b4a52,
    text: 0xe9e6cf, muted: 0x8db0af, faint: 0x6d9493, select: 0x12363d,
    glow: 0x35d6d9, signal: 0xffb454, bad: 0xff7a70,
    twitch: 0xa06ef0, kick: 0x55a83f,
};

const RAMPS = {
    twitch: [0x072229, 0x35296b, 0x6b45b8, 0xa06ef0, 0xe3d2ff],
    kick: [0x072229, 0x14482d, 0x2f7a35, 0x62bd49, 0xd8f7c4],
};

export function mix(a, b, amount) {
    const channel = shift => Math.round(((a >> shift) & 255) + (((b >> shift) & 255) - ((a >> shift) & 255)) * amount) << shift;
    return channel(16) | channel(8) | channel(0);
}

/** One hue per source, from the ground color up to nearly white. */
export function heat(source, intensity) {
    const ramp = RAMPS[source];
    const position = Math.max(0, Math.min(1, intensity)) * (ramp.length - 1);
    const step = Math.min(ramp.length - 2, Math.floor(position));
    return mix(ramp[step], ramp[step + 1], position - step);
}

export const css = color => `#${color.toString(16).padStart(6, '0')}`;
