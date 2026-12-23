/**
 * Creates an element. Everything given as a child string becomes a text node,
 * so messages written by strangers can never turn into markup.
 */
export function h(tag, props = {}, ...children) {
    const element = document.createElement(tag);
    for (const [name, value] of Object.entries(props)) {
        if (value === null || value === undefined) continue;
        if (name.startsWith('on')) element.addEventListener(name.slice(2), value);
        else if (name in element) element[name] = value;
        else element.setAttribute(name, value);
    }
    element.append(...children.flat().filter(child => child !== null && child !== undefined && child !== false));
    return element;
}

export const $ = selector => document.querySelector(selector);

/** Sends JSON and returns JSON. Failures carry the message the app sent back. */
export async function send(method, path, body = {}) {
    const response = await fetch(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const answer = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(answer.error ?? `The app answered with ${response.status}`);
    return answer;
}

let hideTimer;
export function notify(text) {
    const notice = $('#notice');
    notice.textContent = text;
    notice.classList.add('shown');
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => notice.classList.remove('shown'), 3500);
}
