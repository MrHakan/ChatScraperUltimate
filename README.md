# ChatScraperUltimate

Listens to small Minecraft streams on Twitch and Kick and collects the server addresses people mention, such as `play.aternos.me` or `world.exaroton.me:25566`.

![The web console: a waterfall of chat activity with found servers labelled, above the list of servers and the messages that mentioned them](docs/web-console.png)

## Start

You need [Node.js](https://nodejs.org) 22.12 or newer. Nothing else: no `npm install`, no accounts, no browser download.

```sh
npm run demo     # invented streams, no network
npm start        # the real thing
```

`npm start` opens the terminal below and a web console at <http://localhost:4753>. Both show the same thing at the same time, so use whichever you like.

![The terminal interface with the same waterfall, list and details](docs/terminal.png)

## What it reads

| | Twitch | Kick |
| --- | --- | --- |
| Stream titles | every scan | every scan |
| Live chat | as it happens, up to 300 chats at once | |
| Recent chat | recordings, continuing where it stopped | the history of every chat, every scan |
| Pinned messages | | every scan |

By default it covers Twitch streams with up to 10 viewers and all Minecraft streams on Kick, and scans every 10 minutes.

- **Every message counts once.** A message heard live and found again in the recording is one mention, not two. Times are when it was said, not when it was read.
- **Spelled out addresses are found too.** `harbor dot aternos dot me`, `harbor (.) aternos (.) me` and similar are put back together and marked as a best guess.
- **Links go to the exact moment.** If the message is in a recording, the link opens it at that second.
- **Mentions** lists messages that contain a keyword but no address.

### The waterfall

Time runs down and channels run across, Twitch on the left and Kick on the right. Every channel keeps its place, so a busy chat draws a vertical line. A bright horizontal line is a scan reading all titles. Labels mark where a server was mentioned; click one to open it. In the web console, point at a column to see which channels it stands for.

## Terminal keys

| Key | |
| --- | --- |
| `↑` `↓` or `j` `k`, `Enter`, `Esc` | Choose a server, read its mentions, go back |
| `/` | Search addresses, channels and messages |
| `V` `T` `O` | Change source, status, sort order |
| `C` `L` | Copy the address, open the stream or recording |
| `G` | Ask the server whether it is online |
| `F` `A` | Favorite, archive |
| `E`, `Ctrl+E` | Save the list as JSON or CSV in `data/exports` |
| `S`, `1`, `2`, `R` | Start or stop everything, Twitch, Kick; scan now |
| `Tab` `W` `?` `Q` | Next view, web console, help, quit |

In the web console `j` `k` `/` `c` `f` `a` `g` do the same.

## Command line

```sh
node index.js --headless               # no interface, prints finds line by line
node index.js --headless --json        # one JSON object per find, for scripts
node index.js list --search survival   # saved servers, with filters
node index.js export servers.csv       # or .json
node index.js check play.example.net   # ask one server for its status
node index.js --help                   # everything else
npm run doctor                         # test every service the app depends on
```

The web console only answers on the computer it runs on. To reach it on a server, forward the port: `ssh -L 4753:localhost:4753 you@server`.

## Settings

Change them under **Settings** in the web console. They apply at once and are stored in `config/settings.json`.

Two things are optional:

- **Discord alerts.** Add a webhook for Twitch finds, Kick finds, or both. Each new server is announced once, ever.
- **A Twitch app.** Without one, Twitch lists up to a few hundred streams per language. A client ID and secret from the [Twitch developer console](https://dev.twitch.tv/console/apps) let the official API list all of them.

Credentials stay in `config/` on your computer. The web console can replace them but never shows them.

## Coming from version 2

- Your settings, credentials and server history are picked up automatically. The old history is kept as `data/discoveries.v1.json`.
- Mention counts start lower. Version 2 counted a message again every time it reread it, so the old totals were not real. The count now starts from the distinct messages that were kept.
- Listening starts on launch. Turn that off per source in Settings.
- `cache/`, `logs/` and `node_modules/` are no longer used and can be deleted.

## When something stops working

Twitch and Kick change their sites without notice, and most of what this app reads is not an official API. Run `npm run doctor`: it tries each service once and says which one fails. The app itself shows the same problem next to the source and keeps retrying.

Two limits shape how it reads. Twitch answers 100 questions about recorded chat per ten seconds and then pretends there are no messages, so the app stays below that and includes a question with a known answer in every request to notice when it happens. Kick refuses in bursts, so one refusal makes all requests to Kick wait.

## How it is built

```
src/
  engine.js        connects everything; the interfaces are views of it
  sources/         Twitch and Kick: read titles and messages, nothing more
  addresses.js     finds addresses in text
  ledger.js        servers, mentions, and the history file
  activity.js      the waterfall
  minecraft.js     the status request the game itself uses
  shared/          filtering, wording and colors used by both interfaces
  terminal/        terminal interface
  web/             local server and web console
```

A new source is one file: extend `Source`, implement `scan(signal)`, and call `say()` with everything you read. The engine decides what matters.

```sh
npm test         # no network needed
npm run check    # syntax only
```

A few promises the tests hold it to: text from chat is never treated as markup or terminal codes, other websites cannot use the local console, status checks cannot be pointed at your home network and only happen when you ask, and the chat logs it reads are not stored. Only messages that mention a server are kept.

## License

[GNU General Public License v3.0](LICENSE). The bundled fonts, Jersey 15 and Hanken Grotesk, are under the [Open Font License](src/web/public/fonts/OFL.txt).
