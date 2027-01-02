# DropItX CLI

![CI](https://github.com/dropitx-io/dropitx-cli/actions/workflows/ci.yml/badge.svg)

Developer-friendly file sharing from the command line, plus an MCP server that
lets AI agents publish pages to [dropitx.site](https://dropitx.site). Files and
pages can be encrypted on your machine before anything is uploaded, and an
encrypted vault keeps notes that only you can read.

## Installation

Requires Node.js 20 or newer.

```bash
npm install -g dropitx
```

Or run it without installing:

```bash
npx dropitx upload file.txt
```

QR codes (terminal and PNG) are built in; there are no optional extras.

## Quick Start

### Set up your API key

```bash
dropitx config set-key shk_your_api_key_here
```

Get your API key from the [DropItX Dashboard](https://dropitx.site/dashboard).
Uploads also work without a key.

### Upload a file

```bash
dropitx upload file.txt
```

The share link is printed on its own line, so scripts can grab it:

```bash
dropitx upload file.txt | grep '^URL: ' | cut -d' ' -f2
```

### Upload from stdin (pipe)

```bash
echo "Hello, world!" | dropitx
cat file.txt | dropitx
```

### Upload with options

```bash
# Password protection (prompts, hidden, when no value follows the flag)
dropitx upload file.txt --password
dropitx upload --password s3cret file.txt

# Expiration time
dropitx upload --expires 1h file.txt

# Burn after reading
dropitx upload --burn file.txt

# Custom slug (single file only)
dropitx upload --slug my-file file.txt

# Show a QR code, or save one as PNG
dropitx upload --qr file.txt
dropitx upload --qr-file qr.png file.txt

# Combine options
dropitx upload file.txt --expires 7d --burn --qr --password
```

`-p/--password` takes an optional value: if the next argument is not an
option it is used as the password. Put the flag last (or give it a value) to
be prompted instead.

### Upload multiple files

```bash
dropitx upload file1.txt file2.txt file3.txt
dropitx upload *.txt
```

### Upload text directly

```bash
dropitx text "Hello, world!"
dropitx text --filename note.md "# My Note"
```

### Enable the Claude Code skill

```bash
dropitx skill install
```

Installs `drop-plan` to `~/.claude/skills/drop-plan/` — a Claude Code skill
that shares a plan, phase file, or brainstorm/report doc (markdown or HTML)
as a dropitx link. Once installed, say things like "share this plan with the
team" in Claude Code, or invoke it directly with `/drop-plan`. Re-run with
`--force` after upgrading `dropitx` to pick up the latest copy.

### Use it from an AI agent (MCP)

```bash
claude mcp add dropitx --env DROPITX_API_KEY=shk_... -- npx -y dropitx mcp
```

Any MCP client that launches stdio servers works:

```json
{
  "mcpServers": {
    "dropitx": {
      "command": "npx",
      "args": ["-y", "dropitx", "mcp"],
      "env": { "DROPITX_API_KEY": "shk_..." }
    }
  }
}
```

See [docs/mcp-server-guide.md](docs/mcp-server-guide.md) for the fourteen tools: the ten page and comment tools, and `vault_search`, `vault_read`, `vault_write` and `vault_backlinks` for encrypted notes. There is no tool for the trash.

### Encrypt before uploading

With `--encrypt` the content is sealed on your machine first, with the same
format the [dropitx.site](https://dropitx.site) web app uses, and the server
stores ciphertext only. It needs an API key and an account key.

```bash
# Once: create the account key (type a passphrase twice; it is not shown)
dropitx key init

dropitx upload secret.txt --encrypt
URL: https://dropitx.site/s/abc123#key=...
```

The `URL:` line carries the key after `#key=`: that whole line is the link,
and only someone who has it can read the page. To read a page back:

```bash
dropitx get 'https://dropitx.site/s/abc123#key=...'      # the full link
dropitx get abc123 --unlock                               # your own page, with your account key
```

Scripts pass the passphrase on stdin or in `DROPITX_PASSPHRASE`, never as an
argument:

```bash
printf '%s\n' "$PASSPHRASE" | dropitx upload secret.txt --encrypt --key-stdin
DROPITX_PASSPHRASE="$PASSPHRASE" dropitx get abc123 --unlock
```

More in [End-to-end encryption](#end-to-end-encryption).

## Commands

### `dropitx upload`

```
Usage: dropitx upload [options] [files...]

Options:
  -p, --password [password]  Password protection (prompts if no value)
  -e, --expires <time>       Expiration time (e.g., 1h, 7d, 1w)
  -b, --burn                 Burn after reading
  -s, --slug <slug>          Custom slug (3-32 chars)
  -q, --qr                   Show QR code
  --qr-file <path>           Save QR code to file
  --encrypt                  Encrypt on this machine before uploading (needs `dropitx key init`)
  --key-stdin                Read the account passphrase from stdin (one line)
```

With no files, `upload` reads piped stdin. Bare `dropitx` does the same and
accepts the same options before any command name. With `--key-stdin`, stdin
carries the passphrase, so give `upload` file arguments. `--key-stdin` is for
pipes: in a terminal it is refused, because the passphrase would show as it
is typed. Leave it out there and the passphrase is asked for, hidden.

A file is typed by its bytes: one that is not valid UTF-8 is stored as a
binary file whatever its name, so a `.md` or `.html` name does not make it
a page.

### `dropitx text`

```
Usage: dropitx text [options] <content>

Options:
  -f, --filename <name>      Filename for the content
  -p, --password [password]  Password protection
  -e, --expires <time>       Expiration time
  -b, --burn                 Burn after reading
  -s, --slug <slug>          Custom slug
  -q, --qr                   Show QR code
  --encrypt                  Encrypt on this machine before uploading
  --key-stdin                Read the account passphrase from stdin (one line)
```

With `--encrypt`, `text` is sealed as a page: `.html` and `.htm` stay HTML,
anything else is Markdown. Without `--filename` the page is named
"Untitled document".

### `dropitx key`

```
Usage: dropitx key init [--key-stdin]
       dropitx key status
```

`key init` creates the account key that encrypted pages are sealed with. It
asks for a passphrase, typed twice and not shown (at least 15 characters, not
a common password), and prints a recovery code once: keep it, it is the only
way back in if the passphrase is lost. At the prompt Backspace erases and
Ctrl-U starts the line over; other control keys are ignored, and Ctrl-C
aborts. The CLI never stores the passphrase,
and it is never an argument. `key status` says whether a key exists and when
it was last updated. Both need an API key.

### `dropitx get`

```
Usage: dropitx get [options] <url|slug>

Options:
  -o, --out <file>     Write the content to this file instead of stdout
  --key <base64url>    The data key of the encrypted page, when the link has no #key=
  --unlock             Open your own copy of the page with the account passphrase
  --key-stdin          Read the account passphrase from stdin (one line)
  -y, --yes            Read the page even when reading uses it up
```

Fetches a page: by slug, by `https://dropitx.site/s/<slug>`, or by that link
with its `#key=`. An encrypted page is decrypted on your machine. A text page
goes to stdout, or to `--out`; a file goes to `--out`, or to a file named
after it (an existing file is never overwritten: pass `--out` to choose
another name). A file whose name starts with a dot or a dash is saved under
the page's slug instead: the sender's name never creates a hidden file on
your machine, nor one that a shell takes as an option.
A page that deletes itself once read (burn after reading, or one download) is
read only after `[y/N]`, or right away with `--yes`.

### `dropitx vault`

```
Usage: dropitx vault list
       dropitx vault create <name>
       dropitx vault pull [vault]
       dropitx vault push [vault]
       dropitx vault status [vault]
       dropitx vault put [vault] <path> <file|->
       dropitx vault get [vault] <path>
       dropitx vault search [vault] <query> [--tag <tag>] [--limit <n>]
       dropitx vault backlinks [vault] <path>
       dropitx vault trash [vault]
       dropitx vault trash remove [vault] <id> [--copy <cameAt>]
       dropitx vault restore <vault> <id>
```

An encrypted vault holds notes: Markdown with a YAML front matter, sealed on your machine with your account key before anything is sent. The server stores ciphertext only: it never sees a path, a title, a tag or the text. It needs an API key and an account key (`dropitx key init`). `<vault>` is a vault's id or its exact name; leave it out when the account has one vault.

```bash
dropitx vault create "Work notes"          # prints the vault's id
dropitx vault put ideas/plan.md plan.md    # a file, or - for stdin
dropitx vault get ideas/plan.md            # the stored text, as it is
dropitx vault search "storage limits"      # title, path, tags and body
dropitx vault search "" --tag work         # every note with a tag
dropitx vault backlinks ideas/plan.md      # the notes that link to it
dropitx vault status                       # cursor, notes, waiting writes, storage
dropitx vault trash                        # copies kept for 30 days: deleted notes, and a note's earlier text
dropitx vault restore <vault id> <item id> # brings one of them back
```

- **The note.** The file is the whole note text, as `get` prints it: a front matter with `path`, and `title`, `tags` and your own keys when you want them. A file without front matter gets its `path`. A file whose front matter names another path is refused. When the file's `path` is missing, is not a valid path, or is spelled in another case or Unicode form than the one you give, the path you give is written in its place. Every save writes `dx-save-count`, one over the highest count this machine has seen for the note. A path is relative, uses `/`, ends in `.md`, and follows the DropItX web app's vault item format (`docs/vault-item-format.md` in its repository), so a note reads the same there.
- **Nothing is lost.** A save is sealed and staged on this machine first, then sent with the revision it is based on. When the note changed on the server in the meantime, the server's note stays and your text becomes a conflict copy, `ideas/plan (conflict copy 2026-12-17 143005 UTC).md`, whether the two changed the same line or different ones: a conflict always makes a copy, until the format can prove which text a save started from (a save count cannot, since a version from another line of saves can carry a higher count). A version from a device that had not seen your last change (its save count is lower, or the same in another container) is a concurrent edit: it is never refused and never dropped. On a note this machine holds, your text stays and the other becomes a conflict copy, with a save of your own still waiting too; when the version from the server has the text your waiting save started from, nothing changed for it: it is saved once more and sent over that version, and no copy is made. When a newer version from another device takes a note, the text this machine had goes to the trash for 30 days and the note is marked. The highest save count this machine has seen for a live note never goes down. So a version whose count equals it, in another container, is a concurrent edit, never a newer version. A save that replaces a write of yours still waiting continues that write: it is a conflict when the note moved on since, so it never writes over a change that edit never saw. An edit of a note that was deleted on another device puts the note back, at the next free path when another note has taken its path (with the passphrase given: a push without one cannot see a path and sends the edit as it was sealed). A conflict copy that cannot be synced (it would be over the limit for one item) is kept on this machine and is not pushed. So is a conflict copy the server would not take: it stays as a note here, `dropitx vault search` lists it with the mark `kept on this machine, not pushed`, and saving its path again makes a new note on the server. Run `dropitx vault pull` before the first `put` on a machine, so it knows the note's revision. `put` gets a whole file, so it cannot know which version of the note the file was written on: it saves the file as it is, on the revision this machine holds for the note, and when the note changed on another device since, the rules above decide what happens, whatever text the file was written on. A `put` of the text the note already has saves a new version too. The format's rules for a save that was written on another text need the version the save started from; a later version of the format may carry it in an optional key.
- **What the server answers is checked.** Each version the server hands back is opened with your key before it is shown or searched. A version that cannot be read is refused: it does not open, it is not a note's, or its `dx-save-count` is missing or has another form. When this machine has a version of its own, that one is saved again over it and the command says so: `The server had a version of ideas/plan.md that could not be read; your version was saved again as revision 12.` That version is the note this machine holds, or an edit of it that continues the note. An edit waiting in conflict with the note never goes back over it: the edit becomes a conflict copy, and the note goes back. When it has none, the version is kept aside, shown under `Unsorted/<item id>.md`, and nothing is sent. Either way the note stays marked. The save count is no reason to refuse: a version with a higher count is the note, and a container this machine already synced, handed back at another revision, is a replay and gets nothing. `dropitx vault status` says how many notes met a version on the server that is not the note. A pull needs no key, so the check runs in the next command that has one.
- **Marks.** A note that breaks a rule of the format is still opened, and is marked: it has no front matter, its front matter cannot be read, its path is not valid (it is under `Unsorted/<item id>.md`), its path cannot exist beside another note, two notes have one path, its path differs from the one in its container, its save count is missing, or the server had a version of it that could not be read, handed back a container this machine already synced at another revision, held a version from a device that had not seen your last change, brought the note back after a delete, took the note with another text (the text it had is in the trash), changed it again while a save of yours was being sent, or holds a change that was not taken because the trash is full. A note edited here after a delete on another device is marked, and so is one whose waiting edit became a conflict copy. A note is marked too when the server handed back a version that does not say it is this note (it was not taken), when an older build saved it without its note id (save it again, so that other clients show it), or when a write could not be pushed because the server asked to wait (429 `Retry-After`), refused the request (400), needs sign-in again (401), the key is not allowed (403), the server does not hold the vault (404 `vault_not_found`), the account's storage is full (413 `storage_limit`), the item is too large (413 `item_too_large`), or the vault is full (403 `item_limit_reached`). `dropitx vault search` shows a marked note's marks in words on its first line; `dropitx vault status` counts each mark when the passphrase is given without a prompt. A title or a tag that is not valid is no mark: the file name is the title then, and the tag is left out.
- **The trash.** When a note is deleted on another device, the last version this machine synced is kept for 30 days, as ciphertext. When a newer version from another device takes a note with another text, the text this machine had is kept the same way, and first: only then does the version take the note, which is marked. Each copy stays 30 days from the day it came to this machine, and a vault keeps at most 1,000 copies and 1 GiB across all trash copies (including deleted notes), and no container over 10 MiB. A rule that needs a trash copy writes it first; when the trash cannot take it (full or write failure), the rule — including a tombstone delete from the server — is not carried out: the note keeps its text, is marked `trash-full`, and each run re-reads the item from the server (at most 100 items per run, oldest waiting first) until the change is carried out. `dropitx vault trash` lists the copies with the day each came; `dropitx vault trash remove [vault] <id> [--copy <cameAt>]` removes trash copies for good to free room. `dropitx vault restore <vault> <id>` brings a copy back: a deleted note as a new version of the same note, at the next free path when another note has taken its path; any other copy as a conflict copy, because a copy never replaces a live text. Of several copies of an item it brings back one, the copy of the delete, else the last that came: an earlier copy can be brought back by no command, and the command says how many the trash keeps, until when, and that it brings back only one. When a deleted note is back already, because another device brought it back, its copy becomes a conflict copy instead. An edit of the note that was waiting to put it back becomes a conflict copy too, so a restore never drops it. When the server holds a version of it that cannot be read, it is not brought back and stays in the trash. When the trash is full and a change from another device needs a copy, the change is not taken: the note keeps its text and is marked, `dropitx vault status` says so, and `dropitx vault pull` (with the passphrase given), `dropitx vault push`, `dropitx vault put` and `dropitx vault restore` exit 1 and name the notes that are behind, whenever any note of the vault is behind; the read commands keep their warning and exit 0. A copy leaves the trash 30 days after it came; the next run after that takes the change.
- **When the server refuses a write**, the note stays on this machine and is marked with the reason: on 429, the push ends at once without retrying, remembers the `Retry-After` time on disk, marks unpushed notes, and sends no writes in later runs until that time passes; on 400, 401, 403 (`team_key_not_allowed`, `insufficient_scope`), 404 (`vault_not_found`), 413 (`storage_limit`, `item_too_large`), and 403 (`item_limit_reached`), the note stays on this machine with its mark and the run stops without sending further blocked writes; on network errors or 5xx, the run ends without changing anything held and a later run sends the same again. The fifth limit, the vault limit, is answered when a vault is created, so no note is involved then.
- **The passphrase** comes as for every encrypted command: `--key-stdin`, `DROPITX_PASSPHRASE`, or the hidden prompt. A command asks for it only when a step needs it. `pull`, `status` and `trash` never ask. So to name the vault for one of them by its name, give the passphrase with `--key-stdin` or `DROPITX_PASSPHRASE`; without it they exit 2 and say so, and a vault can always be named by its id. With a passphrase given to `pull` or `push` without a prompt, what the server answered is checked at once.
- **A pull is bounded.** It stops with an error if the server keeps saying there is more while its cursor does not move, and after 10,000 pages; both times it says to run `dropitx vault pull` again, and what the pages brought is kept.
- **On this machine** the cache is `~/.dropitx/vaults/<vault id>/`, ciphertext only: `items/` holds what the server answered last, `accepted/` the versions that passed the check (the only ones shown and searched), `refused/` the versions kept aside, `trash/` the copies of the trash (one file per container of an item), and `state.json` the cursor and the writes waiting to be sent. If `state.json` cannot be read, no command writes anything: each stops and says so, because the writes waiting in that file would be lost. Search and backlinks run over the notes decrypted in memory; nothing decrypted is written to disk.

#### Links and tags

The CLI finds `[[links]]` and `#tags` with the web app's own pass over the note's text: that pass is copied unchanged into this package, so `dropitx vault search` by tag and `dropitx vault backlinks` answer the same as the web app. The format's corpus, 44 notes with the links and tags each must give, is part of this package's tests, and so are the web app's own test vectors.

### `dropitx config`

```
Usage: dropitx config <action> [value]

Actions:
  set-key <api_key>    Set your API key
  show                 Show current configuration
  set-url <url>        Set custom API URL
```

### `dropitx qr`

```
Usage: dropitx qr [options] <url>

Options:
  -o, --output <path>  Save the QR code image to a file instead of printing it
```

### `dropitx comments`

```
Usage: dropitx comments list <slug> [--since <timestamp>] [--password <password>]
       dropitx comments add <slug> <text> [--reply-to <id>] [--password <password>]
```

Needs an API key. Comments are signed by the key's name.

### `dropitx mcp`

Starts the MCP stdio server.

### `dropitx skill install`

```
Usage: dropitx skill install [options]

Options:
  --force  Overwrite an existing installed copy
```

## Expiration Formats

- `1h` — 1 hour
- `6h` — 6 hours
- `24h` or `1d` — 1 day
- `7d` or `1w` — 1 week
- `30d` or `1m` — 30 days

With `--encrypt` the server understands `1h`, `6h`, `24h`, `7d`, `30d` or a
number of seconds. Anything else prints a warning and is not sent: the page
then lives for the server's default of 30 days.

## Environment Variables

- `DROPITX_API_KEY` — API key (overrides config file)
- `DROPITX_API_URL` — API base URL (overrides config file; default `https://api.dropitx.site`)
- `DROPITX_FRONTEND_URL` — base URL used to build share links (default `https://dropitx.site`)
- `DROPITX_PASSPHRASE` — the account passphrase for scripts (read once, then removed from the environment; the CLI never stores it)
- `NO_COLOR` — disable colored output

For a local backend, run `dropitx config set-url http://localhost:8000` or set `DROPITX_API_URL`.

## Configuration File

Configuration is stored at `~/.dropitx/config.json` (files written by the
earlier Python CLI keep working):

```json
{
  "api_key": "shk_xxxxxxxxxxxxx",
  "api_url": "https://api.dropitx.site"
}
```

## Examples

```bash
# Share a log file with your team
dropitx upload --expires 7d app.log --password

# Share a quick note
echo "Meeting at 3pm" | dropitx --expires 1h

# Share a code snippet
dropitx text --filename script.py "$(cat script.py)"

# Share with burn after reading
dropitx upload --burn secret.txt

# Share a secret so that only the holder of the full link can read it
dropitx upload --expires 24h --encrypt secret.txt

# Save an encrypted file someone shared with you
dropitx get 'https://dropitx.site/s/abc123#key=...' --out secret.txt
```

## End-to-end encryption

`--encrypt` (and `encrypt` on the MCP tools) seals the content on your machine
before anything leaves it, in the DropItX format the web app uses (DXE1), so
that only someone holding the right key can read it. The server stores
ciphertext and cannot read it. The
format, the test vectors and the tests are shared with the web app, and this
package is tested against the web app's own code.

How the keys travel:

- **The data key travels in the link.** `--encrypt` prints
  `URL: <url>#key=<key>`. Anyone with that full link can read the page; the
  address without the key (`Page without key: <url>`) cannot open it. The
  server never sees the key: a browser does not send the part after `#`.
  A QR code made with `--qr` or `--qr-file` for an encrypted upload is that
  full link, key included.
- **Your account key** lets you open your own pages without the link. It is
  created by `dropitx key init` and protected by a passphrase; the server
  stores only two wrapped copies of it, never the passphrase itself.
- **The passphrase** comes from a hidden prompt, from `--key-stdin`, or from
  `DROPITX_PASSPHRASE` for scripts. It is never a command-line argument (those
  land in shell history and process lists), and the CLI never stores it.

Limits to know:

- An encrypted file or page holds at most 50 MiB.
- The CLI reads at most 64 KiB of the account key record, 1 MiB of an item's details and
  80 MiB of a page from the server. A larger answer is refused before it is parsed.
- A decrypted text page goes to the terminal as it is, byte for byte, the way `curl` or
  `cat` write a file: nothing in it is filtered. For a page you did not write, use
  `--out <file>` or a pager.
- Reading a page that deletes itself once read (burn after reading, or one
  download) uses it up: `get` asks first, and the MCP `get_page` needs
  `confirm_consume: true`.
- A private encrypted page cannot be read through the API yet, and neither can
  older versions of an encrypted page: open those in the web app.
- A page encrypted here cannot be turned back into a plain one from the CLI,
  and a plain page cannot be encrypted here.

JavaScript zeroing of a key in memory is best effort: a runtime may have
copied a buffer before it was cleared. Nothing is written to disk.

## API Key

Get your API key from the [DropItX Dashboard](https://dropitx.site/developers).

API keys start with `shk_` (personal) or `sht_` (team). The CLI does not validate the prefix; the server does.

## Development

```bash
git clone https://github.com/dropitx-io/dropitx-cli.git
cd dropitx-cli
npm install
npm run typecheck
npm test
npm run build        # compiles src/ to dist/
node dist/cli.js --help
```

Changes between releases are listed in [CHANGELOG.md](CHANGELOG.md).

## License

MIT License - Copyright (c) 2026 DropItX
