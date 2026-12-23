import { SORT_NAMES, queryServers, sourcesOf } from '/shared/query.js';
import { PLACES, SOURCE_NAMES, ago, channelUrl, describeSource, describeStatus, plural, sightingUrl, splitAddress } from '/shared/text.js';
import { $, h, notify, send } from './dom.js';
import { SettingsDialog } from './settings.js';
import { Waterfall } from './waterfall.js';

const FIRST_ROWS = 200;
const TABS = ['servers', 'mentions', 'log'];
const LIMITS = { mentions: 200, logs: 500 };

const state = {
    servers: new Map(), sources: new Map(), mentions: [], logs: [],
    selected: decodeURIComponent(location.hash.slice(1)) || null, tab: 'servers', showAll: false, busy: false,
};
const filters = { search: '', source: 'all', status: 'active', sort: 'recent' };
const settings = new SettingsDialog();
const waterfall = new Waterfall({ onPick: address => { showTab('servers'); select(address); } });

// ── Changes ──────────────────────────────────────────────────────────────

async function attempt(action) {
    try { return await action(); } catch (error) { notify(error instanceof TypeError ? 'The app is not answering' : error.message); return null; }
}

const serverPath = address => `/api/servers/${encodeURIComponent(address)}`;

async function change(address, changes, done) {
    const server = await attempt(() => send('PATCH', serverPath(address), changes));
    if (server && done) notify(done);
}

function select(address, { scroll = false } = {}) {
    state.selected = address;
    history.replaceState(null, '', address ? `#${encodeURIComponent(address)}` : location.pathname);
    const server = state.servers.get(address);
    if (server?.unread) change(address, { unread: false });
    render();
    $('#detail').scrollTop = 0;
    if (scroll) rows.get(address)?.scrollIntoView({ block: 'nearest' });
}

async function copy(address) {
    try { await navigator.clipboard.writeText(address); notify(`Copied ${address}`); }
    catch { notify('The browser did not allow copying'); }
}

async function check(address) {
    state.busy = address;
    render();
    await attempt(() => send('POST', `${serverPath(address)}/check`));
    state.busy = null;
    render();
}

function archive(server) {
    // Move on to the neighbor, so a long list can be worked through quickly.
    const list = visible();
    const index = list.findIndex(item => item.address === server.address);
    const next = list[index + 1] ?? list[index - 1];
    change(server.address, { archived: !server.archived, unread: false }, server.archived ? 'Restored' : 'Archived');
    if (index >= 0 && matchMedia('(min-width: 52.01rem)').matches) select(next?.address ?? null, { scroll: true });
}

// ── Drawing ──────────────────────────────────────────────────────────────

let scheduled = false;
function render() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
        scheduled = false;
        drawSources();
        drawServers();
        drawDetail();
        if (state.tab !== 'servers') drawFeeds();
        const unread = [...state.servers.values()].filter(server => server.unread && !server.archived).length;
        document.title = `${unread ? `(${unread}) ` : ''}ChatScraperUltimate`;
        $('#count-servers').textContent = state.servers.size || '';
        $('#count-mentions').textContent = state.mentions.length || '';
    });
}

const visible = () => queryServers(state.servers.values(), filters);

function address(text, tag = 'span') {
    const [name, domain] = splitAddress(text);
    return h(tag, { className: 'address' }, h('b', {}, name), h('i', {}, domain));
}

function drawSources() {
    for (const element of document.querySelectorAll('.source')) {
        const { source } = element.dataset;
        const status = state.sources.get(source);
        if (!status) continue;
        const running = status.state === 'running';
        if (!element.firstChild) {
            element.append(
                h('h2', {}, SOURCE_NAMES[source]),
                h('p', { className: 'doing' }, h('span', { className: 'now' }), h('span', { className: 'totals' })),
                h('button', { type: 'button', className: 'scan', onclick: () => attempt(() => send('POST', `/api/sources/${source}`, { action: 'scan' })) }, 'Scan now'),
                h('button', { type: 'button', className: 'toggle', onclick: () => attempt(() => send('POST', `/api/sources/${source}`, { action: state.sources.get(source).state === 'running' ? 'stop' : 'start' })) }),
            );
        }
        element.className = `source ${status.error ? 'error' : status.state}`;
        const now = describeSource(status);
        element.querySelector('.now').textContent = now;
        element.querySelector('.now').title = now;
        element.querySelector('.totals').textContent = `${plural(status.channels, 'stream')}, ${plural(status.read, 'message')} read`;
        element.querySelector('.scan').hidden = !running || Boolean(status.phase) || !status.nextScanAt;
        element.querySelector('.toggle').textContent = running ? 'Stop' : 'Start';
        element.querySelector('.toggle').setAttribute('aria-label', `${running ? 'Stop' : 'Start'} ${SOURCE_NAMES[source]}`);
    }
}

// Rows are kept between draws, so focus and scrolling survive live updates.
const rows = new Map();

function drawRow(server) {
    const latest = server.sightings[0];
    const li = rows.get(server.address) ?? h('li', {}, h('button', { type: 'button', onclick: () => select(server.address) }));
    const button = li.firstChild;
    const when = ago(server.lastSeen);
    const signature = `${JSON.stringify(server)}|${when}`;
    if (li.signature !== signature) {
        li.signature = signature;
        button.className = server.unread ? 'unread' : '';
        button.replaceChildren(
            h('span', { className: 'address' }, server.favorite ? '★ ' : null, ...address(server.address).childNodes),
            h('span', { className: 'badges' }, sourcesOf(server).map(source => h('span', { className: source }, SOURCE_NAMES[source]))),
            h('span', { className: 'when' }, when),
            h('span', { className: 'snippet' }, `${latest.channel}: ${latest.text}`),
            h('span', { className: 'times', title: plural(server.count, 'mention') }, `${server.count}×`),
        );
    }
    button.setAttribute('aria-current', server.address === state.selected);
    rows.set(server.address, li);
    return li;
}

function drawServers() {
    const list = visible();
    const shown = state.showAll ? list : list.slice(0, FIRST_ROWS);
    const elements = shown.map(drawRow);
    const parent = $('#servers');
    if (elements.length !== parent.children.length || elements.some((element, i) => element !== parent.children[i])) {
        const focused = document.activeElement;
        parent.replaceChildren(...elements);
        if (focused?.isConnected && parent.contains(focused)) focused.focus({ preventScroll: true });
    }
    const showAll = $('#show-all');
    showAll.hidden = shown.length === list.length;
    showAll.textContent = `Show all ${list.length}`;
    $('#exports').hidden = !list.length;
    const query = new URLSearchParams(filters);
    $('#export-csv').href = `/api/export/servers.csv?${query}`;
    $('#export-json').href = `/api/export/servers.json?${query}`;

    const empty = $('#empty');
    empty.hidden = list.length > 0;
    const isFiltered = filters.search || filters.source !== 'all' || filters.status !== 'active';
    const isRunning = [...state.sources.values()].some(source => source.state === 'running');
    empty.textContent = isFiltered ? 'No server matches. Clear the search or change the filters.'
        : isRunning ? 'Listening. Servers appear here as soon as someone mentions an address.'
            : 'Nothing is running. Start Twitch or Kick above to begin listening.';
}

/** The message with the address picked out, however it was written. */
function quote(text, found) {
    const at = text.toLowerCase().indexOf(found.toLowerCase());
    return h('blockquote', {}, at < 0 ? text : [text.slice(0, at), h('mark', {}, text.slice(at, at + found.length)), text.slice(at + found.length)]);
}

const timestamp = seconds => [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, Math.floor(seconds) % 60].map(n => String(n).padStart(2, '0')).join(':');

function drawSighting(sighting, server) {
    const when = ago(sighting.at);
    const about = [PLACES[sighting.place], sighting.viewers !== null && plural(sighting.viewers, 'viewer'), sighting.times > 1 && `${sighting.times} times`].filter(Boolean).join(', ');
    return h('li', {},
        h('header', {}, h('strong', { className: sighting.source }, sighting.channel), h('span', {}, about), h('time', { dateTime: sighting.at, title: new Date(sighting.at).toLocaleString() }, when === 'now' ? 'just now' : `${when} ago`)),
        quote(sighting.text, server.address.split(':')[0]),
        sighting.rebuilt && h('small', {}, 'The address was spelled out, so this is a best guess.'),
        h('a', { href: sightingUrl(sighting), target: '_blank', rel: 'noreferrer' }, sighting.vodId ? `Watch the replay at ${timestamp(sighting.offset ?? 0)}` : `Open ${channelUrl(sighting.source, sighting.channel).slice(8)}`));
}

function drawDetail() {
    const server = state.servers.get(state.selected);
    document.body.classList.toggle('has-selection', Boolean(server) && state.tab === 'servers');
    document.body.classList.toggle('reading-feed', state.tab !== 'servers');
    const parent = $('#detail');
    const signature = server ? `${JSON.stringify(server)}|${state.busy}|${ago(server.lastSeen)}` : `none ${state.servers.size > 0}`;
    if (parent.signature === signature) return;
    parent.signature = signature;
    if (!server) {
        parent.replaceChildren(h('p', { className: 'hint' }, state.servers.size ? 'Choose a server to see who mentioned it, where and when.' : null));
        return;
    }
    const focused = parent.contains(document.activeElement) ? document.activeElement.dataset.action : null;
    const action = (name, label, onclick, props = {}) => {
        const button = h('button', { type: 'button', onclick, ...props }, label);
        button.dataset.action = name;
        return button;
    };
    const isBusy = state.busy === server.address;
    parent.replaceChildren(...[
        action('back', 'Back to the list', () => select(null), { className: 'back' }),
        address(server.address, 'h2'),
        h('div', { className: 'actions' },
            action('copy', 'Copy address', () => copy(server.address), { className: 'primary' }),
            action('check', isBusy ? 'Asking the server…' : 'Is it online?', () => check(server.address), { disabled: isBusy }),
            action('favorite', server.favorite ? '★ Favorite' : 'Add to favorites', () => change(server.address, { favorite: !server.favorite }), { 'aria-pressed': String(server.favorite) }),
            action('archive', server.archived ? 'Restore' : 'Archive', () => archive(server))),
        server.status && h('div', { className: `status ${server.status.state}` },
            h('p', {}, describeStatus(server.status)), server.status.motd && h('p', {}, server.status.motd), h('p', {}, `Checked ${new Date(server.status.checkedAt).toLocaleString()}`)),
        h('p', { className: 'summary' }, `Mentioned ${plural(server.count, 'time')} since ${new Date(server.firstSeen).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`),
        h('ul', { className: 'sightings' }, server.sightings.map(sighting => drawSighting(sighting, server))),
    ].filter(Boolean));
    if (focused) parent.querySelector(`[data-action="${focused}"]`)?.focus({ preventScroll: true });
}

const clock = time => new Date(time).toTimeString().slice(0, 5);

function drawFeeds() {
    if (state.tab === 'mentions') {
        $('#mentions').replaceChildren(...state.mentions.toReversed().map(mention => h('li', {}, h('time', {}, clock(mention.at)),
            h('a', { className: `who ${mention.source}`, href: channelUrl(mention.source, mention.channel), target: '_blank', rel: 'noreferrer' }, mention.channel), h('span', { className: 'text' }, mention.text))));
    } else {
        $('#log').replaceChildren(...state.logs.toReversed().map(entry => h('li', {}, h('time', {}, clock(entry.time)),
            h('span', { className: `who ${entry.source}` }, SOURCE_NAMES[entry.source] ?? 'App'), h('span', { className: `text ${entry.level}` }, entry.message))));
    }
}

function showTab(tab) {
    state.tab = tab;
    for (const name of TABS) {
        $(`#view-${name}`).hidden = name !== tab;
        $(`#tab-${name}`).setAttribute('aria-selected', name === tab);
        $(`#tab-${name}`).tabIndex = name === tab ? 0 : -1;
    }
    render();
}

// ── Input ────────────────────────────────────────────────────────────────

for (const [index, name] of TABS.entries()) {
    $(`#tab-${name}`).addEventListener('click', () => showTab(name));
    $(`#tab-${name}`).addEventListener('keydown', event => {
        const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
        if (!step) return;
        const next = TABS[(index + step + TABS.length) % TABS.length];
        showTab(next);
        $(`#tab-${next}`).focus();
    });
}

const filterForm = $('#filters');
filterForm.elements.sort.append(...Object.entries(SORT_NAMES).map(([value, label]) => h('option', { value }, label)));
filterForm.addEventListener('input', () => {
    for (const field of Object.keys(filters)) filters[field] = filterForm.elements[field].value;
    render();
});
filterForm.addEventListener('submit', event => event.preventDefault());
$('#show-all').addEventListener('click', () => { state.showAll = true; render(); });
$('#open-settings').addEventListener('click', () => settings.open());

addEventListener('keydown', event => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.target.closest('input, select, dialog, [role="tab"]')) return;
    if (event.key === '/') { event.preventDefault(); showTab('servers'); $('#search').focus(); return; }
    if (state.tab !== 'servers') return;
    const step = { ArrowDown: 1, j: 1, ArrowUp: -1, k: -1 }[event.key];
    if (step) {
        event.preventDefault();
        const list = visible();
        const index = list.findIndex(server => server.address === state.selected);
        const next = list[Math.max(0, Math.min(list.length - 1, index + step))];
        if (next) select(next.address, { scroll: true });
        return;
    }
    const server = state.servers.get(state.selected);
    if (!server) return;
    ({ c: () => copy(server.address), f: () => change(server.address, { favorite: !server.favorite }), a: () => archive(server), g: () => check(server.address), Escape: () => select(null) })[event.key]?.();
});

// ── Live updates ─────────────────────────────────────────────────────────

const on = {
    snapshot(data) {
        state.servers = new Map(data.servers.map(server => [server.address, server]));
        state.sources = new Map(data.sources.map(source => [source.name, source]));
        state.mentions = data.mentions;
        state.logs = data.logs;
        $('#demo').hidden = !data.demo;
        settings.update(data.settings);
        for (const [source, channels] of Object.entries(data.channels)) waterfall.setChannels(source, channels);
        waterfall.reset(data.rows);
    },
    server({ server }) { state.servers.set(server.address, server); },
    removed(addresses) { for (const removed of addresses) { state.servers.delete(removed); rows.delete(removed); } },
    source(status) { state.sources.set(status.name, status); },
    mention(mention) { state.mentions.push(mention); if (state.mentions.length > LIMITS.mentions) state.mentions.shift(); },
    log(entry) { state.logs.push(entry); if (state.logs.length > LIMITS.logs) state.logs.shift(); },
    channels({ source, channels }) { waterfall.setChannels(source, channels); },
    settings(data) { settings.update(data); },
};

const events = new EventSource('/api/events');
for (const [name, handle] of Object.entries(on)) events.addEventListener(name, event => { handle(JSON.parse(event.data)); render(); });
events.addEventListener('row', event => waterfall.add(JSON.parse(event.data)));
events.addEventListener('open', () => { $('#offline').hidden = true; });
events.addEventListener('error', () => { $('#offline').hidden = false; });

// Countdowns and ages move on even when nothing happens.
setInterval(render, 1000);
