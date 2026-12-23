import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { runDoctor } from './doctor.js';
import { DATA_DIR, Engine, HISTORY_FILE } from './engine.js';
import { Ledger, publicServer, toCsv, toJson } from './ledger.js';
import { checkServer } from './minecraft.js';
import { FILTERS } from './shared/query.js';
import { PLACES, SOURCE_NAMES, ago, describeStatus, plural, sightingUrl } from './shared/text.js';
import { Terminal } from './terminal/app.js';
import { startWebServer } from './web/server.js';

const DEFAULT_PORT = 4753;

const HELP = `ChatScraperUltimate finds Minecraft server addresses in small Twitch and Kick streams.

  npm start                      Open the terminal and the web console
  npm run demo                   The same with invented streams, no network
  npm run doctor                 Test every service the app depends on

  node index.js [start]          Same as npm start
      --headless                 No terminal interface, print finds line by line
      --json                     With --headless: one JSON object per line
      --open                     Open the web console in your browser
      --port <number>            Web console port (default ${DEFAULT_PORT})
      --no-web                   Do not start the web console
      --demo                     Invented streams, no network
  node index.js list             Print saved servers
      --search <words>  --source ${FILTERS.source.join('|')}
      --status ${FILTERS.status.join('|')}
      --sort ${FILTERS.sort.join('|')}  --json
  node index.js export <file>    Save servers to a .csv or .json file (same filters)
  node index.js check <address>  Ask one Minecraft server for its status`;

const OPTIONS = {
    help: { type: 'boolean', short: 'h' }, demo: { type: 'boolean' }, headless: { type: 'boolean' }, json: { type: 'boolean' },
    open: { type: 'boolean' }, web: { type: 'boolean', default: true }, port: { type: 'string', default: String(DEFAULT_PORT) },
    search: { type: 'string' }, source: { type: 'string' }, status: { type: 'string' }, sort: { type: 'string' },
};

class UsageError extends Error {}

function savedServers(options) {
    for (const [field, allowed] of Object.entries(FILTERS)) {
        if (options[field] !== undefined && !allowed.includes(options[field])) throw new UsageError(`--${field} must be one of ${allowed.join(', ')}`);
    }
    const ledger = new Ledger({ file: path.join(DATA_DIR, HISTORY_FILE), log: (level, message) => { if (level !== 'info') console.error(message); } });
    ledger.load();
    return ledger.query(options);
}

function list(options) {
    const servers = savedServers(options);
    if (options.json) { console.log(JSON.stringify(servers.map(publicServer), null, 2)); return; }
    const width = Math.max(0, ...servers.map(server => server.address.length));
    for (const { address, lastSeen, count, sightings: [latest] } of servers) {
        console.log(`${address.padEnd(width)}  ${ago(lastSeen).padStart(4)}  ${String(count).padStart(4)}x  ${SOURCE_NAMES[latest.source]}/${latest.channel}: ${latest.text.slice(0, 80)}`);
    }
    console.error(plural(servers.length, 'server'));
}

function exportFile(options, target) {
    const format = path.extname(target ?? '');
    if (!['.csv', '.json'].includes(format)) throw new UsageError('Name a .csv or .json file, for example: node index.js export servers.csv');
    const servers = savedServers(options);
    fs.writeFileSync(target, format === '.csv' ? toCsv(servers) : toJson(servers));
    console.log(`Saved ${plural(servers.length, 'server')} to ${path.resolve(target)}`);
}

async function check(address) {
    if (!address) throw new UsageError('Name an address, for example: node index.js check play.example.net');
    const status = await checkServer(address.toLowerCase());
    console.log(`${address}: ${describeStatus(status)}${status.motd ? `\n${status.motd}` : ''}`);
    return status.state === 'unreachable' ? 1 : 0;
}

export function openBrowser(url) {
    const [command, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
        : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
    // Machines without a browser simply have nothing to open.
    spawn(command, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

/** Finds on stdout, everything else on stderr, so the output can be piped. */
function printFinds(engine, asJson) {
    engine.on('log', ({ time, level, source, message }) => console.error(`${time.slice(11, 19)} ${source.padEnd(6)} ${level === 'info' ? '' : `${level}: `}${message}`));
    engine.on('server', ({ server, isNew }) => {
        if (!isNew) return;
        const [found] = server.sightings;
        console.log(asJson ? JSON.stringify(server) : `${server.address}  ${SOURCE_NAMES[found.source]}/${found.channel} (${PLACES[found.place]}): ${found.text}  ${sightingUrl(found)}`);
    });
}

async function start(options) {
    const port = Number(options.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError('--port must be a number from 0 to 65535');
    const interactive = !options.headless && process.stdin.isTTY && process.stdout.isTTY;
    const engine = new Engine({ demo: options.demo });
    if (!interactive) printFinds(engine, options.json);
    engine.open();

    let web = null;
    if (options.web) {
        try {
            web = await startWebServer(engine, { port });
            engine.log('info', `Web console: ${web.url}`);
        } catch (error) {
            if (error.code !== 'EADDRINUSE') throw error;
            // Two copies would overwrite each other's history.
            if (!options.demo) throw new Error(`Port ${port} is taken. If ChatScraperUltimate is already running, use that window. Otherwise pick another port with --port`);
            engine.log('warn', `Port ${port} is taken, so this demo has no web console`);
        }
    }

    let terminal = null;
    await new Promise((resolve, reject) => {
        process.once('SIGINT', resolve);
        process.once('SIGTERM', resolve);
        if (interactive) {
            terminal = new Terminal(engine, { consoleUrl: web?.url, openBrowser, onQuit: resolve });
            // Whatever happens, never leave the user's terminal in raw mode.
            process.once('exit', () => terminal.close());
            try { terminal.open(); } catch (error) { reject(error); return; }
        }
        if (interactive || options.headless || options.demo) {
            if (options.headless) for (const name of Object.keys(engine.sources)) engine.control(name, 'start');
            else engine.autoStart();
        } else {
            reject(new UsageError('This needs an interactive terminal. Add --headless to run without one'));
        }
        if (options.open && web) openBrowser(web.url);
    }).finally(async () => {
        terminal?.close();
        await web?.close();
        await engine.close();
    });
}

export async function main(argv) {
    try {
        const { values: options, positionals: [command = 'start', argument] } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, allowNegative: true });
        if (options.help || command === 'help') { console.log(HELP); return 0; }
        const commands = { start: () => start(options), list: () => list(options), export: () => exportFile(options, argument), check: () => check(argument), doctor: () => runDoctor() };
        if (!Object.hasOwn(commands, command)) throw new UsageError(`Unknown command "${command}"`);
        return await commands[command]() ?? 0;
    } catch (error) {
        const expected = error instanceof UsageError || error.code?.startsWith('ERR_PARSE_ARGS');
        console.error(expected ? `${error.message}\nRun "node index.js --help" to see everything it can do.` : error.message);
        return 1;
    }
}
