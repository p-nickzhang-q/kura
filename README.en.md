<p align="center"><img src="assets/icon.png" width="112" alt="Kura"></p>

<h1 align="center">Kura</h1>

<p align="center">A local media library manager for two kinds of libraries:<br>
<b>general video</b> (movies / TV / anime / variety) and <b>numbered</b> (Japanese adult video).<br>
Windows desktop app + an agent-facing CLI + optional self-hosted server/web UI (Docker, ADR 0028) + native Android client,<br>
sharing one TypeScript core and one SQLite file.</p>

<p align="center">
  <a href="https://github.com/p-nickzhang-q/kura/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/p-nickzhang-q/kura?color=blue"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MIT-green"></a>
</p>

**[中文](README.md) · English**

> **Heads up: the UI is Chinese-only.** No i18n, by design — both target audiences are
> Chinese/Japanese-speaking. But everything a script or an agent needs is language-neutral:
> the CLI takes flags, returns JSON (`kura schema --json` describes itself), and the **exit code
> is the primary signal**. If you only want the CLI, the Chinese UI never gets in your way.

---

- **No daemon by default.** The desktop app and CLI run when you open them and exit when you close them; an **optional self-hosted server + web UI** (Docker, LAN only, [ADR 0028](docs/ADR/0028-服务端与网页版.md)) is available as an always-on host.
- **The server is single-user and LAN-only**: access-token gate (the token is a password), no public exposure (use a VPN or your own reverse proxy + HTTPS for remote), no multi-user/accounts, no media-server features.
- **The CLI is a single static binary** — ~40ms cold start, zero dependencies.
- **All three hosts (desktop / CLI / server) share one SQLite file**: desktop and CLI never talk over a port, they just read and write the same database.
- **The three actions never trigger each other**: `scan` (disk only) → `scrape` (network only) →
  `organize` (dry-run by default; `--apply` touches your files).

## What it does

48 files piled up in the root directory → 55 directories. Video and its NFO move together;
anything it can't identify stays exactly where it is:

![Before and after](docs/images/organize.gif)

## Why it might be interesting

- **It writes NFO *and* reads it back.** Point a second machine at the same drive and
  `kura nfo recover` rebuilds the whole library from the `.nfo` files already sitting on disk —
  no re-scraping, no re-matching. The reader only accepts a whitelist of fields, so playback state
  (`<playcount>`, `<watched>`, `<resume>`) written by Emby can never leak in.
- **Field-level provenance.** Every field remembers which source gave it (`javbus` / `javdb` /
  `dmm` / `tmdb` / `nfo` / manual). You can lock a field; a re-scrape won't overwrite it.
- **Dry-run by default, everywhere.** `organize` prints the plan; nothing moves until `--apply`.
  A rename where the target exists is always `skip`, never overwrite.
- **An agent-facing CLI.** `kura schema --json` is the command list; exit codes are
  `0 / 2 / 3 / 4 / 5 / 10` (ok / usage / retryable / needs-a-human / not-found / bug);
  stdout carries data, stderr carries logs.

## Screenshots

**To-do** — the default page. Each row is one action, and the number is "how much is left right now":

![To-do](docs/images/todo.png)

**General video library** (list / detail). Identity is a TMDB id; episode counts show `on disk / declared`:

![Video list](docs/images/items-video.png)

![Video detail](docs/images/detail-video.png)

**Poster wall** — the items page has a second view. The list is for reading fields and doing
batch work; the wall is for finding something to watch:

![Poster wall](docs/images/wall.webp)

Artwork comes from Kura's own download cache first, then from an existing `poster.jpg` /
`folder.jpg` already sitting in the library. Only when both are missing does it draw a
placeholder (the first letter of the title) — not a grey box that looks like a load error.

**Numbered library** (list / detail). Fields are tracked per source and can be locked individually:

![Numbered list](docs/images/items-av.png)

![Numbered detail](docs/images/detail-av.png)

**Organize preview** — plan first, disk second:

![Organize preview](docs/images/organize.png)

**Settings** — data directory, source credentials, translation endpoint, proxy, update check:

![Settings](docs/images/settings.png)

## CLI

`kura --help` for the overview, `kura schema --json` for the machine-readable list.
Argument parsing, `--help` and `schema` are all derived from **one declaration**, so they can't drift apart.

**Global flags**: `--json` (machine channel; auto-on when not a TTY) · `--stream` (JSONL events) ·
`--data-dir <path>` · `--yes`

### Libraries

| Command | What it does |
|---|---|
| `library list` | List libraries (name / root / domain / file count / organize enabled) |
| `library add <name> <root> [--domain av\|video] [--no-organize]` | Create. **The domain is fixed at creation time** |
| `library rename <lib> --to <name>` | Rename (collisions error out; no silent suffixing) |
| `library relocate <lib> <newRoot> [--apply]` | After a disk swap: rewrite indexed paths, move nothing |
| `library set-template <lib> --dimension <dim>` | Switch to a preset organize dimension |
| `library set-template <lib> --template '<tpl>'` | Custom template, e.g. `'{actor}/{year}/{number}'` |
| `library set-organize <lib> --no-organize` | Index-only mode: never moves, renames, or creates directories |
| `library repair-paths [lib] [--apply]` | Fix stale indexed paths after a manual move |
| `library remove <lib>` | Delete the library. **Index only — files untouched, items kept** |

Dimensions: `number` `actor` `actors` `studio` `label` `series` `content_type` `year`.

### Scan and scrape

| Command | What it does |
|---|---|
| `scan <lib> [--dry-run] [--force]` | Disk only: register files, parse numbers, create item stubs. `--force` allows removing >30% of registered files |
| `scrape <number> [--source a,b] [--dry-run]` | Network only: multi-source, field-by-field best pick, snapshot saved |
| `scrape <number> --type <type>` | Items without a number need an explicit type |
| `scrape --pending [--limit N] [--retry-failed]` | Batch: everything still missing a title |
| `scrape --library <videoLib>` | Scrape a video library via TMDB |

### Organize and NFO

| Command | What it does |
|---|---|
| `organize <lib> [--apply]` | **Dry-run by default.** Lists move / write-nfo / copy-image / skip. `--apply` touches disk |
| `nfo sync [lib\|number] [--apply] [--include-unscraped] [--limit N]` | **Two-way**: no network source → fill gaps from NFO; has one → write back (only fields Kura knows, the rest is preserved byte for byte) |
| `nfo write` / `nfo import` | Write-only / read-only |
| `nfo recover <videoLib> [--apply]` | Rebuild items from the TMDB ids found in on-disk `.nfo` files |
| `cleanup [lib] [--apply]` | Delete directories left holding nothing but a poster and an NFO |

### Items

| Command | What it does |
|---|---|
| `item list [--library L] [--state unscraped\|scraped\|exhausted] [--limit N] [--offset N]` | Paged list |
| `item list [--type] [--actor] [--studio] [--label] [--series] [--director] [--tag] [-q kw]` | Filters, combinable |
| `item list --sort number\|title\|release\|studio\|duration\|updated [--desc]` | Sorting; empty values always sort last |
| `item get <number>` | Full metadata plus the per-field source |
| `item set <number> --title … --plot … --actors a,b` | Manual edit; **auto-locks** what you touched |
| `item lock <number> title,plot` / `item unlock …` | Locked fields survive re-scraping |
| `item retype <number> <type>` | Change content type (drives scrape routing and `{content_type}` paths) |
| `item retype --detect [--apply]` | Find every item the current parser would classify differently |
| `item merge <from> --into <to>` | Merge two items for the same film (movies only) |

### Binding files (video libraries)

| Command | What it does |
|---|---|
| `file list [--library L] [--unparsed] [--limit N]` | Indexed files |
| `file reveal <number>` | Where this item lives on disk |
| `file dirs` | Pending bindings (files per directory, how many have a parseable episode) |
| `file bind <dir> --tmdb tmdb:tv:1399 [--season N]` | Bind a whole directory to a TMDB identity, then scrape it |
| `file bind <dir> --local [--title N] [--type movie\|tv]` | **Add manually**: `local:` identity, tagged UGC, no source |
| `file unbind <dir>` | Unbind |
| `file set-season <dir> --season N` | Force a season (one show split across directories) |
| `file set-episode <path> --episode N` / `file clear-episode <path>` | Fix a single episode number |

### Everything else

| Command | What it does |
|---|---|
| `resource fetch <number>` | Download poster (portrait) + thumb (landscape) into the local cache |
| `translate <number>` / `translate --pending [--limit N]` | Japanese → Chinese, title and plot only |
| `translate --repair` | Rebuild "translated but not recorded" items from the local cache (no requests) |
| `source list` | Per-source status and what config is missing |
| `source test <id> [--probe number]` | One command to verify credentials and parsing |
| `task list [--limit N]` | Recent tasks |
| `task show <id>` / `task retry <id>` / `task cancel <id>` / `task delete <id>` | Task detail, retry, cancel, delete |
| `config get` | Read config (**secrets masked**) |
| `config set --tmdb-api-key …` | TMDB key (the only video-library source) |
| `config set --dmm-api-id … --dmm-affiliate-id …` | DMM credentials |
| `config set --llm-base-url … --llm-api-key … --llm-model …` | Any OpenAI-compatible endpoint |
| `config set --translate / --no-translate` | Auto-translate after scrape |
| `config set --save-images / --no-save-images` | Copy images next to the video (default on) |
| `config set --proxy auto\|http://…\|''` | Proxy: `auto` probes common ports, empty follows the system |
| `config test-llm` | Actually send one model request |
| `config path` | Where the config file is |
| `doctor` | Self-check: data dir, database, driver, schema version, counts |
| `version` · `schema` | Version · machine-readable command list |

### Exit codes

`0` ok · `2` usage error · `3` retryable · `4` needs a human · `5` not found · `10` internal bug

The exit code is the primary signal, not the text on stdout. stdout carries data; logs go to stderr.

## Two kinds of libraries

One library belongs to exactly one domain, **chosen at creation and immutable** — it decides
recognition, sources, and the organize shape.

| | General video (`video`) | Numbered (`av`) |
|---|---|---|
| Identity | **TMDB id** | The number in the filename |
| Sources | TMDB | DMM / JavBus / JavDB |
| Recognition | Directory = one show, filename gives season/episode; a movie = no episode anywhere in the directory | Regex + content-type heuristics |
| Organize shape | `Show (Year)/Season 01/Show - S01E01.mkv` · `Movie (Year)/Movie (Year).mkv` | `{dimension}/{number}` |
| When it can't tell | Goes to the "unrecognized" tree, **left for a human to bind** (never guessed) | Goes to the "unrecognized" page; rename and rescan |

**The video domain does not guess.** Filenames are written in too many ways, and a wrong guess
renames a whole season. Recognition covers a small set of forms; everything else is left to you,
and TMDB search results are always picked by a human.

## Data sources

| Source | Status | Notes |
|---|---|---|
| `tmdb` | **works** | The only video-library source; free API key |
| `dmm` | **works** | Official DMM/FANZA API, needs affiliate credentials |
| `javbus` | **works** | HTML parsing, verified against real pages |
| `javdb` | **works** | HTML parsing. Currently behind a **Cloudflare challenge**: datacenter IPs get 403; uncensored entries need a login |
| `fixture` | works | Reads offline samples from a directory; used by tests |

Missing credentials exit with **4 (NEEDS_INPUT)** rather than silently returning an empty item.

## Install

**[Releases](https://github.com/p-nickzhang-q/kura/releases/latest)**

| Artifact | Size | What it is |
|---|---|---|
| `Kura-x.y.z-setup.exe` | ~98MB | Windows installer (choose directory, shortcuts, uninstaller) |
| `Kura-x.y.z-setup-cli.exe` | ~125MB | Same, **plus the CLI** — `kura` works in a terminal afterwards |
| `Kura-x.y.z-portable.exe` | ~90MB | Portable, double-click to run |
| `kura-x.y.z-win-x64.exe` | ~110MB | The single-file CLI, if you don't want the GUI |
| `Kura-x.y.z-android.apk` | ~51MB | Native Android client (libVLC direct-play first, compatible transcode fallback; upgrades over existing installs); see [apps/android/README.md](apps/android/README.md) |

> The Docker server image is not a Release asset — see [Server / Web UI](#server--web-ui-docker-optional).

**Pick `-setup-cli` if you want to type `kura` in a terminal.** It installs to
`%LOCALAPPDATA%\Programs\Kura\cli\` and appends that to your user PATH (the uninstaller
removes it again, character for character).

> The CLI cannot live next to `Kura.exe`: Windows filenames are case-insensitive, so
> `Kura.exe` and `kura.exe` are the *same file* — putting them together overwrites the GUI.
>
> **Open a new terminal** for the PATH change to apply. The installer broadcasts the
> environment change, but already-running windows never see it.

> **Unsigned.** Windows will say "unknown publisher" — click *More info → Run anyway*.
> Uninstalling does **not** delete `%APPDATA%\kura` (index and config).

Requirements: Windows 10/11 for the desktop app. The CLI is a single binary with no runtime
dependency. The database is plain SQLite; schema migrations run automatically on open.

## Server / Web UI (Docker, optional)

Besides the desktop app and CLI, Kura has an **optional self-hosted server** ([ADR 0028](docs/ADR/0028-服务端与网页版.md)): it runs on a NAS or any Linux box with Docker, so scanning, scraping, organizing and playback keep working with your computer off.

- **Full management surface**: libraries, scan, scrape, NFO sync, translate, organize (preview → apply only with explicit `confirm:true`), settings, library management, video-domain binding, to-do, tasks with SSE progress, playback and progress write-back.
- **One UI**: the web UI is the same Vue build as the desktop app (`KuraApi` with `ipc` / `http` transports); `/lan?token=...` is the phone playback page.
- **Android needs no changes**: the app just takes baseUrl + token. The CLI can open the same database too (cross-process lease lock for long tasks; conflicts return retryable exit code `3` / HTTP 409).
- **Migrating an old library**: `pathMappings` maps logical paths from an old Windows/desktop library onto Linux/NAS mounts (the database always stores logical paths and is never rewritten); same-path mounts need no config.
- **Image**: `registry.cn-hangzhou.aliyuncs.com/nickzhang/kura-server:latest` (always the newest image; no pinned version), multi-arch (AMD64 + ARM64), with `ffmpeg`/`ffprobe` built in. Same tag and same commands; Docker picks the variant matching your machine (or pass `--platform linux/arm64` / `--platform linux/amd64` explicitly). Or build it from the repo root: `docker build -f packages/server/Dockerfile -t kura-server:latest .`.

**Three steps**:

```bash
# 1) Pull and run with the port and volumes mapped (or use packages/server/docker-compose.yml)
docker run -d --name kura-server -p 48620:8080 \
  -e PUID=1000 -e PGID=1000 -e KURA_BROWSE_ROOTS=/media \
  -v kura-data:/data -v /volume1/video:/media \
  --restart unless-stopped \
  registry.cn-hangzhou.aliyuncs.com/nickzhang/kura-server:latest

# 2) Get the access token: generated on first start (without KURA_TOKEN) into /data/config.json (0600)
docker exec kura-server cat /data/config.json   # serverToken; logs and /healthz never print the token

# 3) Open the web UI: http://<host>:48620/?token=<token>
#    Phone playback page: http://<host>:48620/lan?token=<token>
#    Android app: baseUrl = http://<host>:48620 + the same token
```

- The web UI stores the access token in the browser's `localStorage` (it survives closing and reopening the browser; a legacy `sessionStorage` token is migrated automatically), and immediately removes `?token=` from the address bar. The token is a password: on a shared computer, when switching devices, or if you suspect a leak, clear site data or rotate `serverToken` / `KURA_TOKEN`.
- `/data` holds `kura.db`, `resources/`, `translations.db`, `config.json` (0600) and `logs/`; use a local volume, not a network share.
- `PUID`/`PGID` decide media-volume permissions (a read-only volume can be mounted `:ro`; the server then reports `organizeAvailable:false` and still allows preview and playback).
- `KURA_BROWSE_ROOTS` bounds the directories the web UI may browse when adding libraries (the Docker sample defaults to `/media`).
- Synology / FnOS notes, path mappings, read-only volumes, reverse proxy + TLS, backups and upgrades are in [docs/dev/deploy-nas.md](docs/dev/deploy-nas.md) (Chinese); routes, environment variables and auth details in [docs/dev/server.md](docs/dev/server.md) (Chinese).

> **Security boundary**: single user, LAN only; the access token is a password — whoever has it can manage the whole library. **Do not expose it directly to the public internet**; for remote access use a VPN or your own reverse proxy + HTTPS. No multi-user/accounts and no media-server features. Upgrading the image migrates the database schema — **back up `/data` first**, and upgrade the desktop app/CLI sharing that `kura.db` to the same version.

## Phone playback (LAN)

The phone playback page is `/lan?token=<token>`, available from both the desktop app's embedded LAN server and the Docker server; the Android client takes baseUrl + token (see [apps/android/README.md](apps/android/README.md)).

- **Desktop embedded**: optional in Settings and **off by default**; the desktop main process serves a read-only LAN playback page and API with a random token, and releases the listener when the switch is turned off, the app quits, or the window closes. The port is always within the fixed range **48620–48639**, preferring 48620 so the phone's saved URL stays valid; there is no random/ephemeral port fallback and no port is persisted in config. On startup, bounded read-only diagnostics identify what holds a candidate port; **only a confirmed old Kura process** (never the current process, parents/ancestors, system PIDs, or debug / diagnostic-only mode) is gracefully terminated and, if needed, force-terminated before retrying from 48620. Non-Kura or unknown processes and Windows reserved ports are never killed; the error reports PID/process name or a `netsh` reserved-port hint.
- **Docker server**: an always-on HTTP server (no switch needed); it listens on `8080` inside the container, recommended host port `48620`. Open `http://<host>:48620/lan?token=<token>` for phone playback (the full web UI is at `/`, see [Server / Web UI](#server--web-ui-docker-optional)).

See ADR 0012 and ADR 0022 (Chinese).

## Development

Requires [Bun](https://bun.sh) ≥ 1.1 and [pnpm](https://pnpm.io) ≥ 9. Behind a slow network, add
`ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`.

```bash
# Generate throwaway test data (fake files + offline samples); never hits a real site
node scripts/make-demo-data.mjs --count 40 --out ./demo-data

bun run cli --help               # run the CLI with zero install
pnpm install && pnpm dev         # desktop app
bun test                         # all tests are offline
pnpm typecheck
bun run build:cli                # -> dist/kura
pnpm --filter @kura/desktop package:win
pnpm --filter @kura/desktop package:installer      # NSIS installer (needs wine on Linux)
pnpm --filter @kura/desktop package:installer:cli  # same + the CLI (+27MB)

# server (Node 22+) + Docker image / compose
pnpm --filter @kura/server build                # -> packages/server/dist/index.js
KURA_DATA_DIR=/tmp/kura-data KURA_PORT=8080 node packages/server/dist/index.js
docker build -f packages/server/Dockerfile -t kura-server:latest .
docker compose -f packages/server/docker-compose.yml up -d --build
```

Layout:

```
packages/core      business logic + SQLite (the only stateful layer)
  domain/          pure functions: identify / aggregate / materialize / dimensions / episodes
  sources/         source interface, routing, dmm / javbus / javdb / tmdb / fixture
  llm/             translation client and cache
  tasks/           scan / scrape / organize / nfo / translate / resources / todo
  api/             transport-agnostic service layer (shared by desktop IPC and HTTP)
  db/              schema migrations, row mapping, actor index, volume fingerprint
packages/cli       the agent-facing CLI
packages/server    optional server: Node + node:sqlite, HTTP + SSE, static hosting, Dockerfile/compose
apps/desktop       Electron main process + Vue 3 UI (KuraApi ipc/http transports)
apps/android       native Android client (Kotlin + Compose + libVLC)
docs/dev           architecture and contracts
```

## Environment

| Variable | Effect |
|---|---|
| `KURA_DATA_DIR` | Override the data directory (default `%APPDATA%\kura`; `/data` on the server/in Docker) |
| `KURA_PROXY` | Override proxy config (also honored by the server; leave empty in a container to go direct) |
| `KURA_TOKEN` | Server access token (overrides `serverToken` in `/data/config.json`; never logged) |
| `KURA_PORT` | Server listen port (default `8080`; Docker recommends mapping host `48620:8080`) |
| `KURA_BROWSE_ROOTS` | Roots the server web UI may browse when adding libraries (defaults to configured library roots; Docker sample uses `/media`) |
| `KURA_FFMPEG` | Absolute path to ffmpeg (without it the server reports transcode disabled; direct playback is unaffected) |
| `KURA_WEB_DIR` | Directory of the Vue build served by the server (`/app/web` in the image) |
| `KURA_DEBUG` | Print stack traces to stderr |
| `KURA_LAN_NO_KILL` | When `1`, the desktop embedded phone playback only diagnoses port occupancy and never terminates an old Kura process |

The full server set (including `KURA_HOST`) is in [docs/dev/server.md](docs/dev/server.md) (Chinese).

> The CLI does **not** read the Windows system proxy (that's an Electron capability). Without
> `KURA_PROXY` or `config.proxy` it connects directly and may time out behind a proxy.

## Scope

Kura is a **metadata and file-organization tool**. It doesn't provide, host, or download any
content. It reads files you already have and fetches publicly available information about them
(titles, release dates, cast). Use it only for content you legally own, and follow the laws and
terms of service where you live.

The self-hosted server/web UI is accepted under [ADR 0028](docs/ADR/0028-服务端与网页版.md) (single-user, LAN-only, access-token gate); multi-user accounts, direct public exposure, media-server features and automatic content downloading remain out of scope.

Explicitly out of scope: subtitle management, multiple versions, extras/collections, episode
reordering, and automatic matching. See [ADR 0002](docs/ADR/0002-产品边界.md) and [ADR 0028](docs/ADR/0028-服务端与网页版.md) (Chinese).

## License

[MIT](LICENSE).

Video metadata from [TMDB](https://www.themoviedb.org/) — this product uses the TMDB API but is
not endorsed or certified by TMDB.
