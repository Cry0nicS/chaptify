# Chaptify for Garmin watches

A Connect IQ `audio-content-provider-app` written in Monkey C. It has its own toolchain and is not
part of `npm run build`. The spec is issue #29 ("Watch app"); background research is in
`docs/research/garmin-connect-iq-audio.md`.

What it does today: the playback configuration menu offers

- **Books**: every book in the watch's library with its status (on watch, files downloaded so far,
  preparing, "Failed - upload again", expired). Picking one offers **Play** (once it has a file on
  the watch), which makes it the book the player plays and opens the player, and **Remove**, which
  calls `POST /api/watch/books/:bookId/remove` and then deletes the book's files on the watch. The
  server stops listing a removed book, so the next sync doesn't bring it back. Remove needs a
  connection: only a `200` removes the book, anything else shows an error and keeps it.
- **Add a book**: registers the watch with `POST /api/watch/devices` the first time, then shows a
  link code from `POST /api/watch/link-codes`. From then on the watch asks the system for a sync
  (below).
- **Sync now**: starts a Wi-Fi sync (below). On a watch that is not linked it says to add a book
  first.
- **Forget this watch**: calls `POST /api/watch/devices/revoke`, then clears app storage and the
  downloaded books.

Removing the book the player plays, or forgetting the watch while a book plays, relaunches the
player instead of staying on the menu. Deleting the file that is playing crashes the app, so the
files stay until the player has started again on what is left, and are deleted then.

If the server no longer knows the watch (its database was reset or restored), every request gets a
`401`. A sync then ends with "Not linked" and changes nothing. **Add a book** registers the watch
again; the books that have files on the watch are kept as local-only books, which the new, empty
library does not delete. They play as before, and Remove deletes them without asking the server.

A sync run (`source/sync-delegate.mc`, a `Communications.SyncDelegate`):

1. Reads every page of `GET /api/watch/library`, sending each page's `next` cursor back unchanged.
   A page that fails, has no `next` key, or gives back the cursor it was asked for ends the run, and
   nothing on the watch changes.
2. Mirrors the library: books no longer listed lose their record, each record drops the files that
   are no longer in the media cache (the system can evict them, the user can clear them), and any
   cached file no record holds is deleted. A `ready` book keeps only the files before the first
   missing one, which download again; other books keep every file still there.
3. Then one `ready` book at a time: fetches its chapter list page by page, keeping only each file's
   id, size and position, and downloads its missing files one at a time, in playback order,
   recording each file as it lands. An interrupted sync resumes after the last recorded file.
4. Acknowledges the book once every file is held (`POST /api/watch/books/:bookId/synced`), 100
   file ids per request, after checking again that every file is still in the media cache. The
   server purges the book once the last id arrives. A failed request stops the book's
   acknowledgement and the next sync sends it again; only the last request's answer can mark the
   book delivered on the watch. The book's plan is let go before the next book starts.

Files are ordered by chapter index, then part index, before they download. Progress is the share of
the run's books that is done, the current one counted by the share of its bytes that has arrived.
Books listed as `preparing`, `failed` or `expired` are skipped.

When a sync runs. **Sync now** always starts one. The system may also start one on its own (not
proven on real firmware, so the website tells the user to choose Sync now); it first asks the app
whether a sync is needed, and the app says yes only while it waits for a book:

- a link code was shown and its book can still turn up: until the code expires plus two hours (the
  server links an upload that began while the code was valid, and an upload may run for
  `NUXT_UPLOAD_MAX_SECONDS`), or until a new book appears in the library;
- a listed book is `preparing`, or is `ready` with files to fetch or to acknowledge.

Otherwise it says no, so system syncs don't repeat for nothing.

A sync that fails or is stopped ends with one short line on the system sync screen, which shows
about 18 characters: "Offline", "Try later" (429), "Watch full" (-1000), "Not linked" (401) or
"Failed", each followed by the response code, or "Sync stopped". After a stop, responses that still
arrive are ignored.

Playback (`source/content-delegate.mc`) plays the chosen book's downloaded files in that order. Next
and previous move between chapters and stop at the book's first and last file. The player shows the
chapter title from the file's tags and the book title as the artist. Where the book was left (file
and second) is saved on every move between files and from the player's `onSong` events (pause, stop,
skip forward or back), so the book resumes there on the next run. Each book keeps its own spot, so
switching books loses nothing. A finished book starts over.

## Layout

| File                         | Holds                                                                                     |
| ---------------------------- | ----------------------------------------------------------------------------------------- |
| `source/chaptify-app.mc`     | The app class and its entry points.                                                       |
| `source/main-menu.mc`        | The playback configuration menu, the Books list and each book's Play and Remove.          |
| `source/sync-delegate.mc`    | The Wi-Fi sync run.                                                                       |
| `source/library.mc`          | The books on the watch: per-book records, mirroring and what a sync does next.            |
| `source/library-test.mc`     | `(:test)` unit tests for the decisions in `library.mc`.                                   |
| `source/sync-test.mc`        | `(:test)` unit tests for when a sync is needed, a stopped sync and deleted files.         |
| `source/playback.mc`         | Where a book is: resume start, next and previous, and saving the spot from player events. |
| `source/playback-test.mc`    | `(:test)` unit tests for `playback.mc`.                                                   |
| `source/pairing.mc`          | Register, fetch a link code, remove a book, forget.                                       |
| `source/status-view.mc`      | The screen that shows progress, the code and its expiry, or an error.                     |
| `source/watch-api.mc`        | The `/api/watch` requests, response and page parsing, and error messages.                 |
| `source/watch-api-test.mc`   | `(:test)` unit tests for the parsing in `watch-api.mc`.                                   |
| `source/content-delegate.mc` | The content iterator the player plays the chosen book through.                            |
| `source/config.mc`           | The server base URL, picked at build time.                                                |

`Application.Storage` holds the bearer token, the listed book ids, the chosen book, until when the
watch waits for a just-linked book, a flag while files wait to be deleted, and per book one record
(title, author, server status, file count and the ids of the files downloaded so far) and one resume
spot (file and second). It grows with the number of books, not with use.

## Setup

1. Install Java (11 or later) and the [Connect IQ SDK Manager][sdk]. In it, download an SDK (9.3.1
   is known to work) and the device profiles you want to build for.
2. Create a developer key once, outside the repo. Losing it means the store app can't be updated.

    ```bash
    mkdir -p ~/.config/garmin && cd ~/.config/garmin
    openssl genrsa -out developer_key.pem 4096
    openssl pkcs8 -topk8 -inform PEM -outform DER -in developer_key.pem -out developer_key.der -nocrypt
    ```

`build.sh` picks the newest SDK under `~/Library/Application Support/Garmin/ConnectIQ/Sdks/` and the
key above. Override them with `CIQ_SDK=<sdk folder>` and `CIQ_KEY=<key.der>`.

## Build

```bash
./build.sh fr265           # bin/chaptify-fr265.prg against https://chaptify.app
LOCAL=1 ./build.sh fr265   # the same against the local development server
./build.sh all             # compile every product in manifest.xml (takes a few minutes)
./build.sh test            # unit tests; needs the simulator running (see below)
```

Builds type-check at the strictest level (`-l 3`). The products in `manifest.xml` are every device
whose profile lists the `audioContentProvider` app type. A device has to be downloaded in the SDK
Manager before `all` can compile it.

The server URL lives in `source/config.mc`. `monkey.jungle` keeps the `:production` one;
`local.jungle`, layered on top by `LOCAL=1`, keeps the `:local` one instead (`http://localhost:3000`,
the `npm run dev` default).

## Run in the simulator

```bash
sdk="$(ls -d ~/Library/Application\ Support/Garmin/ConnectIQ/Sdks/*/ | tail -1)"
"$sdk/bin/connectiq"   # starts the simulator
LOCAL=1 ./build.sh vivoactive5
"$sdk/bin/monkeydo" bin/chaptify-vivoactive5.prg vivoactive5
```

The app starts in playback mode, which plays the chosen book (nothing before a sync). Choose
**Settings > Media Mode > Playback Configuration** in the simulator and run it again to get the
menu.

To reach a local server:

1. Run `npm run dev` and `npm run worker:dev` in the repo root.
2. In the simulator, turn off **Settings > Use Device HTTPS Requirements**. With it on, the
   simulator still sends a plain HTTP request to the server, but hands the app `-1001` (secure
   connection required) instead of the response.
3. Pick **Add a book**. The code it shows goes into the upload form on `http://localhost:3000`.

A local HTTPS server does not help. The simulator checks certificates against its own bundled CA
list, not the macOS keychain, so a certificate from a local CA such as mkcert fails the TLS
handshake ("unknown ca"), and the app sees a `404`. To test over HTTPS, use a host with a publicly
trusted certificate. A real watch always needs HTTPS with a publicly trusted certificate.

Unit tests (`./build.sh test`) run in the same simulator and print `PASSED` or `FAILED` at the end;
the command exits 0 only on `PASSED`. Some tests write the simulator's app storage and put back what
they replace.

## On a watch

Copy `bin/chaptify-<device>.prg` into `GARMIN/APPS/` on the watch over USB. It then shows up under
the watch's music providers. Sideloaded apps have no phone settings, which this app does not need.

[sdk]: https://developer.garmin.com/connect-iq/sdk/
