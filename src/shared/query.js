// The one definition of filtering and sorting, used by both interfaces, the
// command line and exports, so they can never disagree about what is listed.

export const FILTERS = {
    source: ['all', 'twitch', 'kick'],
    status: ['active', 'unread', 'favorites', 'archived'],
    sort: ['recent', 'found', 'mentions', 'address'],
};

export const SORT_NAMES = { recent: 'Last mentioned', found: 'Newest find', mentions: 'Most mentioned', address: 'A to Z' };

const byText = field => (a, b) => (a[field] < b[field] ? 1 : a[field] > b[field] ? -1 : 0);
const SORTS = {
    recent: byText('lastSeen'),
    found: byText('foundAt'),
    mentions: (a, b) => b.count - a.count || SORTS.recent(a, b),
    address: (a, b) => a.address.localeCompare(b.address),
};

export function queryServers(servers, { search = '', source = 'all', status = 'active', sort = 'recent' } = {}) {
    const words = search.toLowerCase().split(/\s+/).filter(Boolean);
    return [...servers].filter(server => {
        if (server.archived !== (status === 'archived')) return false;
        if (status === 'favorites' && !server.favorite) return false;
        if (status === 'unread' && !server.unread) return false;
        if (source !== 'all' && !server.sightings.some(sighting => sighting.source === source)) return false;
        if (!words.length) return true;
        const haystack = [server.address, ...server.sightings.map(sighting => `${sighting.channel} ${sighting.text}`)].join(' ').toLowerCase();
        return words.every(word => haystack.includes(word));
    }).sort(SORTS[sort] ?? SORTS.recent);
}

export function sourcesOf(server) {
    return ['twitch', 'kick'].filter(source => server.sightings.some(sighting => sighting.source === source));
}

export function nextFilter(field, value) {
    const values = FILTERS[field];
    return values[(values.indexOf(value) + 1) % values.length];
}
