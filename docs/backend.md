# Chaptify Backend

## Architecture

The backend is split between the Nuxt/Nitro API process and a separate worker process.
The API accepts uploads, creates durable SQLite jobs, exposes public job status, streams ready
downloads, and reports health. Jobs come in two kinds, distinguished by a `kind` column on the
`jobs` table: `split` cuts an audiobook into a per-chapter ZIP, and `convert` transcodes the whole
file to the other format (mp3 ⇄ m4b). The worker polls SQLite for queued jobs, claims one
atomically, runs `ffprobe`/`ffmpeg` for the job's kind, produces the output artifact (a ZIP for
split, a single audio file for convert) stored at `output_path`, sends Mailgun completion email
through a durable retry path, and runs cleanup.

Runtime files live under `NUXT_STORAGE_ROOT`:

```text
<storage-root>/
    database/chaptify.sqlite
    jobs/<internal-job-id>/
        source/
        chapters/
        output/
```

The storage root must be writable by both API and worker. It is never served statically.

## API Endpoints

- `POST /api/jobs` (the split flow) accepts multipart form fields `file`, `email`, an optional
  `outputFormat` (`mp3` or `m4b`; defaults to the uploaded format), and an optional
  `splitWithoutChapters` (`"true"`/`"false"`; default false). It streams one `.mp3` or `.m4b`
  upload to disk, validates queue and size limits, creates a queued `split` job, and returns `202`.
  When `splitWithoutChapters` is true and the file has no embedded chapters, the worker splits it
  into fixed-length parts (see below) instead of failing.
  An optional `watchCode` (the code a watch shows) links the job to that watch. The code is claimed
  in the same transaction that creates the job. A malformed, unknown, expired or used code fails with
  `400 WATCH_CODE_INVALID`; a watch already holding `NUXT_WATCH_MAX_PENDING_BOOKS` queued,
  processing or ready books it has neither removed nor acknowledged fails with `409 WATCH_LIBRARY_FULL`. Both take the normal abort path
  (partial file deleted, reservation released) and leave the code unclaimed. A watch-bound job is
  processed into MP3 files for the watch instead of a ZIP (see
  [Watch-bound jobs](#watch-bound-jobs)). The API accepts a `watchCode` whatever
  `NUXT_PUBLIC_WATCH_DELIVERY` says; that switch only changes the website (see
  [Watch Delivery Switch and Demand Gate](#watch-delivery-switch-and-demand-gate)).
- `POST /api/watch-codes/check` accepts the JSON body `{"watchCode": "ABC234"}` and says whether
  that code could be claimed right now, so the upload form can refuse a bad code before it sends
  the file. It answers `204` with no body when it could, and otherwise the error the upload would
  end in: `400 WATCH_CODE_INVALID` (also for a malformed body) or `409 WATCH_LIBRARY_FULL`, in the
  usual `{error: {code, message}}` body. It never claims or changes the code; the claim at job
  creation stays the final check. Every request, right or wrong, counts against a per-IP limit
  (`NUXT_WATCH_CODE_CHECK_RATE_LIMIT` per hour, `429` beyond), which is what bounds guessing codes
  here.
- `POST /api/convert` (the conversion flow) accepts multipart form fields `file`, `email`, and a
  required target `outputFormat` (`mp3` or `m4b`, which must differ from the source). It reuses the
  same slot/capacity/reservation/storage machinery as `POST /api/jobs`, creates a queued `convert`
  job, and returns `202`. There is no chapter requirement, so any valid mp3/m4b is accepted.
- `GET /api/jobs/:jobId` returns safe public status, progress, email status, public errors, and a
  `watchBound` boolean (nothing else about the watch).
- `GET /api/download/:token` streams a ready job's artifact (a ZIP for split, a single audio file
  for convert) while the signed email credential is valid. Watch-bound jobs have no download and
  answer `404` here and on the browser download route.
- `POST /api/jobs/:jobId/download` accepts the same-tab browser access credential in the request
  body and streams the ready artifact as an attachment.
- `POST /api/jobs/:jobId/delete` accepts the same-tab browser access credential and immediately
  purges a ready job on request: it forces the job to `expired` (revoking both the emailed link and
  any browser grants), removes the files, and releases the storage reservation — the same end state
  as the retention-window expiry, on demand. Works for both job kinds, and for a watch-bound job
  (see [Watch-bound jobs](#watch-bound-jobs) for what the watch then sees).
- `POST /api/jobs/:jobId/garmin-interest` accepts the same-tab browser access credential and records
  the "Send to my Garmin (coming soon)" tick for a ready split job that is not watch-bound
  (anything else is a `404`). The website only offers the tick while `NUXT_PUBLIC_WATCH_DELIVERY`
  is off. See [Watch Delivery Switch and Demand Gate](#watch-delivery-switch-and-demand-gate).
- `GET /api/health` verifies API runtime, SQLite access, and writable storage.
- `POST /api/contact` validates a contact-form submission (name, email, topic, message) and
  forwards it via Mailgun to `NUXT_CONTACT_RECIPIENT` with the sender's address as Reply-To.
  Nothing is persisted; the route is rate limited per IP (`NUXT_CONTACT_RATE_LIMIT` per hour).
  Topics are `feature`, `bug`, `copyright` and `other`. `copyright` is the takedown channel the
  privacy page and the Connect IQ store listing point to (`/contact?topic=copyright` preselects it);
  its email subject is "Chaptify contact: Copyright or takedown". What the operator does with such
  a notice is in [Takedown Procedure](#takedown-procedure).
- `POST /api/watch/devices` registers a Garmin watch and returns `{deviceId, token}` once. Only the
  token's SHA-256 hash is stored. Rate limited per IP (`NUXT_WATCH_REGISTRATION_RATE_LIMIT` per
  hour).
- `POST /api/watch/link-codes` (`Authorization: Bearer <token>`) returns `{code, expiresAt}`: six
  characters without look-alikes (no 0/O, 1/I/L), single use, valid for 10 minutes, stored hashed.
  Expiry is judged when the upload request starts, so a long upload begun in time still links.
  Rate limited per device (`NUXT_WATCH_LINK_CODE_RATE_LIMIT` per hour).
- `POST /api/watch/devices/revoke` (bearer) revokes the device: its token stops working, and its
  link codes and all its `watch_chapters` rows (chapter titles, sizes, paths), those of delivered
  books included, are deleted in the same transaction. Its queued or ready books are then purged;
  a queued book leaves the queue first and ends as `expired`, never `failed`. A book still
  processing is purged by the worker when processing ends, with no completion email. One failing
  file deletion does not stop the other books from being purged; the call still succeeds and
  cleanup retries the one that failed. Cleanup deletes the device row later (see
  [Watch devices and link codes](#watch-devices-and-link-codes)).
- `GET /api/watch/library?page=` (bearer) returns `{b: [{id, t, a, s, n}], next}`: the books linked
  to this watch (public job id, title, author or null, status, file count). Removed books are not
  listed, delivered or not. For the others `s` is `delivered` once the watch has acknowledged every
  file (whatever the job status), otherwise `preparing` (queued or processing), `ready`, `failed`
  or `expired`. A book purged before the watch confirmed every file is listed as `expired` with
  `n` 0.
- `GET /api/watch/books/:bookId/chapters?page=` (bearer) returns `{c: [{id, i, p, t, d, b}], next}`:
  the book's files in playback order (chapter id, 0-based chapter and part index, title, seconds,
  bytes). `t` is the title as tagged on the file, punctuation included. The watch app rejects a
  page whose items lack `b` (it drives the sync progress), so `b` must stay. A book purged before
  the watch confirmed every file has no rows left and returns an empty list. Another watch's book
  is a `404`.
- `GET /api/watch/chapters/:chapterId/audio` (bearer) streams the file as `audio/mpeg` with its exact
  `Content-Length`, as often as asked while the book is `ready` and not yet acknowledged; otherwise,
  or for another watch's file, a `404`. Limited per watch (`NUXT_WATCH_AUDIO_RATE_LIMIT` files per hour, `429` beyond),
  not by the per-IP download limit.
- `POST /api/watch/books/:bookId/synced` (bearer, body `{chapterIds: [...]}`) marks those files
  delivered and returns `{s}`, the book's status. Once every file is delivered the book is purged
  like `POST /api/jobs/:jobId/delete` (files removed, job `expired`) and stays listed as
  `delivered` with its `watch_chapters` rows, so the watch keeps its copy. Acknowledgements add up,
  so the watch can confirm a long book in batches; the batch that completes it triggers the purge.
  From that moment the audio route answers `404` and the book stops counting against
  `NUXT_WATCH_MAX_PENDING_BOOKS`, even if the file deletion fails (the answer is still `delivered`,
  and cleanup retries the purge). Idempotent; another watch's book is a `404`.
- `POST /api/watch/books/:bookId/remove` (bearer) drops the book from the library, deletes its
  `watch_chapters` rows (chapter titles, sizes, paths) and purges its files if still held. A queued
  book leaves the queue first and ends as `expired`, never `failed`; a book still processing is
  purged by the worker when processing ends, with no completion email. If the file deletion fails,
  cleanup retries it. Idempotent; another watch's book is a `404`. The watch app deletes its own
  copy only after a `200`, so success must stay a `200`.

Watch list pages are cut by size, not item count: each stays under 4 KB (titles and authors are
clipped to 255 characters). `page` is a cursor, not an offset: omit it or send `0` for the first
page, then send the previous page's `next` unchanged until it is `null` (`next` is always present).
`next` is an opaque positive integer (the row id of the page's last item; the library is ordered
by job row id, oldest first, a book's files by file row id, which is playback order), so a book
removed or added between two page reads never makes another one skipped or listed twice. A
`page` that is not a whole number from 0 to 2^53 − 1 is a `400`.

Every bearer-authenticated watch route answers a missing, unknown or revoked token with a bare
`401`, which never says which of the three it was. A watch whose row cleanup has deleted gets the
same `401`.

### Error bodies and small JSON requests

Errors under `/api/` are small JSON whatever the request's `Accept` header says
(`server/middleware/api-json-errors.ts`), because a watch cannot use an HTML error page in place of
a status it branches on. The exception is `/api/download/*`: people open those links in a browser
tab, so an expired link keeps showing the site's error page.

The routes that read a small JSON body (`/api/watch/books/:bookId/synced`,
`/api/watch-codes/check`, `/api/jobs/:jobId/garmin-interest`, `/api/jobs/:jobId/delete`,
`/api/jobs/:jobId/download` and `/api/contact`) read it through `readSmallJsonBody`
(`server/utils/backend/http.ts`), which drops the connection once the body passes 128 KB or takes
longer than 10 seconds. Routes that stream a file (both download routes and the watch audio route)
use `sendFileStream` from the same file, which closes the file when the client goes away. New
routes of either kind should use the same two helpers.

### Watch devices and link codes

There are no accounts: a watch is its own identity. `watch_devices` holds a public device id, the
SHA-256 hash of the device token, and `created_at`, `last_seen_at` (bumped on every authenticated
call) and `revoked_at`. `watch_link_codes` holds each code's hash, its device, `created_at`,
`expires_at` and `used_at`. A code is claimed atomically with the job insert; the job then carries
the device in `jobs.watch_device_id`, and `jobs.watch_removed_at` records a removal from the watch
library. A revoked device's codes cannot be claimed. Device ids, tokens and codes never appear in
job status responses.

None of these rows is kept for good, except those of a book the watch still has:

- **Link codes.** Cleanup deletes a code, used or not, once it expired longer ago than
  `NUXT_UPLOAD_MAX_SECONDS` plus 5 minutes (2 hours 5 minutes with the defaults). It is not
  deleted at expiry, because a code only has to be unexpired when its upload starts and is claimed
  when the upload ends. With `NUXT_UPLOAD_MAX_SECONDS=0` (no upload time limit) a fixed 24 hours
  is used instead. "Forget this watch" deletes the watch's codes at once.
- **Chapter rows** (`watch_chapters`: titles, durations, sizes, paths). Deleted when the book is
  removed on the watch, when the watch is forgotten, and when the book is purged before the watch
  confirmed every file (the uploader's "Delete now", expiry, or removed or forgotten while
  processing). The rows of a delivered book that was not removed stay, because the watch's library
  is a mirror of them.
- **Device rows.** Cleanup deletes a revoked device once none of its books is `queued`,
  `processing` or `ready` (until then the worker and cleanup still read the row to purge those
  books). It also deletes a device that never had a book and was not seen for 30 days (fixed, no
  setting); such a watch gets a `401` and registers again when it next asks for a code. A device
  that is not revoked and has ever been linked to a book is kept until "Forget this watch".
- **Job rows** are never deleted, and `jobs.watch_device_id` is never cleared, so the job status
  keeps reporting `watchBound: true` after its device row is gone. A job whose device row is
  missing is treated like one whose device is revoked.

A book's watch status is derived, top rule wins: removed → not listed, even when it was delivered;
every file acknowledged → `delivered` (whatever the job status, because the watch keeps its copy
after the purge); `queued`/`processing` → `preparing`; `ready` → `ready` while `expires_at` is in
the future, and `expired` from the moment it has passed (the audio route stops serving at that
same moment, without waiting for the next cleanup pass); `failed` → `failed`; `expired` →
`expired`. The `/synced` answer reports the same statuses.

The status endpoint never returns download tokens, submitted email addresses, internal paths, or
provider diagnostics.

### Upload request bounds

Only `NUXT_MAX_CONCURRENT_UPLOADS` requests stream a body at a time, so an upload that never ends
is a denial of service. Three independent bounds apply to each upload request, and any of them
aborts the request, deletes the partial file, releases the storage reservation, and frees the slot:

- `NUXT_UPLOAD_IDLE_TIMEOUT_SECONDS` — no data received for this long. Reset by every chunk, so it
  only catches a fully stalled client and never penalizes a large, steady transfer.
- `NUXT_UPLOAD_MAX_SECONDS` — hard total lifetime, measured from the first byte and never reset.
- `NUXT_UPLOAD_MIN_BYTES_PER_SECOND` — average throughput floor over the whole request, enforced
  after a 15-second grace period for connection setup and TCP slow start.

The last two exist because the idle timeout alone is defeated by a client that trickles a byte
every few seconds; that client is now dropped by the throughput floor. Caddy applies its own
`read_body` deadline as defense in depth (`caddy/Caddyfile`), set above `NUXT_UPLOAD_MAX_SECONDS`
so the application stays the component that terminates the request and does the cleanup.

## States

Processing states are `queued`, `processing`, `ready`, `failed`, and `expired`.

Email states are `pending`, `sent`, and `failed`. Email delivery is independent of processing:
a Mailgun failure never changes a `ready` job to `failed`.

Completion email delivery is at-least-once. If the worker exits after Mailgun accepts a request but
before success is recorded, a later retry may send a duplicate email. Duplicate emails are safe
because they point to the same logical signed download URL for the same ready job.

## Upload History

Every upload also inserts one permanent row into the `upload_history` SQLite table for
operator-facing analysis (there is no public endpoint for it). Each row records the book name
inferred from the uploaded filename, file size, source/output formats, the recipient email (until it is
scrubbed — see below), the current processing and email statuses, the public error code for failures,
and upload/completion timestamps. After the worker probes the file, the row is enriched with the total duration, the
embedded chapter count, and the author/title tags when present; anything unavailable stays `NULL`
so history can be filtered and sorted.

The row is permanent; the address in it is not. `upload_history.email` is scrubbed to `NULL` as soon as
the corresponding `jobs.email` is scrubbed — which for a successful delivery is within seconds of the
completion email being sent, not at link expiry, because the link is already in the recipient's inbox.
The invariant is:

> a history row holds an address only while its job row still does.

It is enforced by one idempotent statement inside the history sync, not wired into each of the five
places that null `jobs.email`, so a future transition inherits the behaviour instead of having to
remember it. It is also self-backfilling: rows written before this existed are scrubbed by the first
sync after deployment, so no separate migration is needed. Testable directly —

```sql
-- must return zero rows
SELECT h.public_job_id FROM upload_history h
JOIN jobs j ON j.public_job_id = h.public_job_id
WHERE j.email IS NULL AND h.email IS NOT NULL;
```

What survives indefinitely is the non-identifying remainder: book name, timestamps, file size,
formats, status, and probed metadata. This reverses the table's original design, which retained the
address forever. Replacing the address with an irreversible per-uploader hash was considered and
rejected: a keyed hash whose secret the operator still holds is _pseudonymous_, not anonymous, so it
would have preserved the liability the change exists to remove. The accepted cost is that
unique-uploader and repeat-uploader counts are not answerable after delivery.

`email TEXT` is nullable in the schema, and `ensureNullableUploadHistoryEmail` relaxes the old
`NOT NULL` on databases created earlier — SQLite cannot alter a constraint in place, and `ensureColumn`
only adds columns. History writes are best-effort bookkeeping: a failed history write logs a warning
and never fails an upload or a job transition.

## Watch Delivery Switch and Demand Gate

Watch delivery (#29) is built: the watch API, the worker path and the watch app exist. Whether the
website offers it is one switch, `NUXT_PUBLIC_WATCH_DELIVERY` (`runtimeConfig.public.watchDelivery`,
default `false`). The website shows one of two things, never both:

- **Off (default).** The upload form has no watch code field and never sends a `watchCode`. The
  split result page shows a "Send to my Garmin over Wi‑Fi (coming soon)" checkbox, the demand gate
  described below.
- **On.** The upload form has the watch code field and the checkbox is gone. Turn it on once the
  watch app is in the Connect IQ store.

The switch changes only the website. The API and the worker handle a `watchCode` either way, and
`POST /api/jobs/:jobId/garmin-interest` keeps working for a client that calls it.

With the switch on, the form normalises the code in the browser (upper case, spaces and dashes
removed) and refuses, before anything is sent, a code that is not 6 characters from the watch
alphabet (no 0, 1, I, L or O). It then calls `POST /api/watch-codes/check` before the upload
starts. `400 WATCH_CODE_INVALID` and `409 WATCH_LIBRARY_FULL` stop the upload and are shown to the
user. Only `204` lets the upload start: a `429`, a timeout (10 seconds), a network failure or any
other error also stops it, with a message asking the user to submit again, so no audio is sent
before the code has passed the check. The server still claims the code when it creates the job. With a code entered, the output format choice is disabled (a watch always
gets MP3) and the form says the book is kept until the watch has collected it, for up to 7 days.
Those 7 days are fixed text matching the default of `NUXT_WATCH_RETENTION_HOURS`, not read from the
setting.

The website and the completion email tell the user to open Chaptify on the watch and choose "Sync
now", with the watch on Wi-Fi. The watch app does tell the system that a sync is needed while it
waits for a book it was just linked to, but it is not proven that Garmin firmware starts a sync on
its own. The app waits for such a book until the code's expiry plus 7200 seconds, a constant in
`garmin/source/pairing.mc` (`UPLOAD_SECONDS`) that mirrors the default of
`NUXT_UPLOAD_MAX_SECONDS`; raise the constant when raising that default.

### Demand gate

While the switch is off, ticking the checkbox inserts one row into `garmin_interest`, keyed by the
public job id and holding nothing else: no email, no device data, no timestamp. The insert is
`INSERT OR IGNORE` and only matches a ready split job, so repeat ticks and reloads count once, and
unticking is not tracked. The status endpoint exposes nothing about it.

The gate was set up before watch delivery was built, with this go/no-go rule: build #29 only if at
least 20% of finished split jobs tick it over two weeks. #29 has been built since; while the switch
is off, the query below still gives the tick rate.
"Finished" means the job reached `ready` (it may since have `expired`), counted by `completed_at`.
Only `markReady` sets `expires_at`, which tells a finished job from one purged before it finished.
Watch-bound jobs never show the checkbox (the endpoint answers them with `404`), so they are left
out.
Timestamps are stored as ISO strings with milliseconds, so keep that format in the range bounds:

```sql
SELECT COUNT(g.public_job_id) AS ticks,
       COUNT(*) AS finished_split_jobs,
       ROUND(100.0 * COUNT(g.public_job_id) / NULLIF(COUNT(*), 0), 1) AS tick_percent
FROM jobs j
LEFT JOIN garmin_interest g ON g.public_job_id = j.public_job_id
WHERE j.kind = 'split'
  AND j.watch_device_id IS NULL
  AND j.status IN ('ready', 'expired')
  AND j.expires_at IS NOT NULL
  AND j.completed_at >= '2026-07-01T00:00:00.000Z' AND j.completed_at < '2026-07-15T00:00:00.000Z';
```

## Processing

By default this version requires embedded chapter metadata. Files without valid embedded chapters
fail with `NO_CHAPTERS_FOUND`. Silence detection, AI chapter detection, manual chapter editing,
accounts, external object storage, Redis, and multi-node workers are intentionally out of scope.

As an opt-in fallback (`splitWithoutChapters` on the upload), a file with no embedded chapters is
split into fixed-length parts titled "Part N" of `NUXT_FALLBACK_SEGMENT_SECONDS` (default 1800 =
30 min) each. A trailing part shorter than 60 seconds is folded into the previous one. This is
gated by `NUXT_MIN_SEGMENTED_DURATION_SECONDS` (default 3600 = 1 h): shorter files are rejected
with `AUDIOBOOK_TOO_SHORT` so a song is never split into pointless segments. Segment count is
still bounded by `NUXT_MAX_CHAPTERS`.

The worker uses `ffprobe` to validate media, chapters, codec, and container, then `ffmpeg` to write
the first audio stream into one ordered file per chapter in the job's requested output format
(`.mp3` or `.m4b`). When the source codec already matches the requested format (MP3 for `.mp3`,
AAC for `.m4b`) the audio is stream-copied without re-encoding; otherwise each chapter is
re-encoded (libmp3lame or aac at 128 kbps). Chapter files explicitly drop inherited chapter
tables, non-audio streams, cover-art video, subtitles, data streams, inherited title metadata,
and unsupported stream layouts. Chapter filenames are sanitized and duplicate names are made
deterministic.

Each file's title tag carries the chapter title as embedded in the book, for ZIP jobs and watch
jobs alike: punctuation such as `:` `/` `?` is kept, and a repeated title gets no " (2)" suffix in
the tag. Only control characters are removed and whitespace collapsed. File names are still
sanitised, numbered and de-duplicated. A title is cut at 90 characters, between whole characters
(never inside an emoji or between a letter and its accent). The title part of a generated file
name is also capped at 200 UTF-8 bytes, so a long CJK title gives a shorter file name than tag and
the name stays under the file system's 255 bytes. The stored display file name of an upload is
capped at 120 characters and 200 bytes the same way.

After ZIP creation succeeds, the source file and intermediate chapter files are deleted. The ZIP
remains available until the configured retention period expires.

### Watch-bound jobs

A split job linked to a watch (`watchCode` on the upload) always produces MP3, whatever
`outputFormat` says, with the same plan as above (stream copy for MP3 sources, libmp3lame 128 kbps
otherwise). No file is longer than `NUXT_WATCH_MAX_PART_SECONDS` (default 3600): a longer chapter
is cut into equal parts titled "<chapter> (part n)", and an untitled chapter is named "Chapter N"
after its place in the book. A stream-copied MP3 part ends on a frame boundary, so it can run about
30 ms over the cap. Each file is tagged with title, album (book title), artist (author)
and track number. The `splitWithoutChapters` fallback works the same way.

`NUXT_MAX_CHAPTERS` counts the book's chapters, not the files. It is checked on the source's
chapters before any cutting, and the parts have no limit of their own. What bounds the number of
files is the arithmetic: cutting adds at most
`NUXT_MAX_AUDIOBOOK_DURATION_SECONDS / NUXT_WATCH_MAX_PART_SECONDS` files to the chapter count.
With the defaults that is 300 + 108000 / 3600 = 330 files at most. Production start refuses a
`NUXT_WATCH_MAX_PART_SECONDS` below 300, which keeps one book at 300 + 108000 / 300 = 660 files,
inside the 1000 files per hour of `NUXT_WATCH_AUDIO_RATE_LIMIT`. Raising the duration limit or the
chapter limit raises that ceiling with it.

The files are kept under `jobs/<id>/output/` and no ZIP is built; the source is deleted as usual.
One `watch_chapters` row per file records its public id, 0-based chapter and part index, title (the
same real title as the file's tag, and what the watch shows), duration, size and storage-relative
path. A ready watch-bound job expires after `NUXT_WATCH_RETENTION_HOURS` (default 168) instead of
`NUXT_JOB_RETENTION_HOURS`. Its completion email has the same subject but no download link. It
reads: 'To download them, open Chaptify on your watch and choose "Sync now". The watch must be on
Wi-Fi.' Interrupted-job recovery and processing failures delete the job's `watch_chapters` rows
together with its partial files.

A watch-bound job gives up its storage reservation as soon as it is `ready`: the book may be held
for days, and its files are on disk and count against free space from then on. ZIP and convert
jobs keep their reservation until they are purged. Nothing else caps the bytes held by ready watch
books across all watches; the per-watch limit is `NUXT_WATCH_MAX_PENDING_BOOKS`.

The uploader's "Delete now" (`POST /api/jobs/:jobId/delete`) works on a ready watch-bound job like
on any other. If the watch had not yet confirmed every file, the book's `watch_chapters` rows go
with the files, and the watch lists the book as `expired` with no files.

### Conversion (`convert` jobs)

A `convert` job (created via `POST /api/convert`) transcodes the whole file to the other format
instead of splitting it. It has no chapter requirement — any valid mp3/m4b is accepted, so it also
works for songs and clips — but it still enforces the codec/container check and the
`NUXT_MAX_AUDIOBOOK_DURATION_SECONDS` upper cap via a lightweight probe that fails fast on invalid
input before any transcode. Because mp3 and m4b never share a codec, conversion always re-encodes
(libmp3lame or aac at 128 kbps); there is no stream-copy path. Unlike the split output, conversion
is a faithful repackage: the source's metadata tags, cover art, and embedded chapters are preserved
(`-map_metadata 0 -map_chapters 0` plus the attached-picture stream). The output is a single file
under `output/`; the source is deleted once the conversion succeeds, and the user-facing download
filename is derived from the original upload name with the new extension.

## Cleanup

Cleanup runs on worker startup, periodically in the worker loop, and can be run independently with
`npm run cleanup:dev` or `npm run cleanup:start` after a production build. Expired ready jobs have
their output artifact and remaining job directory removed, credentials invalidated, and status
changed to `expired`. A user can trigger this same purge immediately via `POST /api/jobs/:jobId/delete`
rather than waiting for expiry. Failed jobs are anonymized and lose their retained files. Abandoned
upload files and orphan job directories are removed best-effort; a directory left behind for a job
that is already `expired` counts as an orphan too, so a purge whose file deletion failed cannot
leak files.

For watch books, cleanup also purges ready books that were removed, acknowledged, or whose watch
was forgotten. That purge normally happens in the request itself; cleanup is the retry for one that
failed. A purge expires the job and drops the `watch_chapters` rows of an unconfirmed book in one
transaction, and each pass also drops such rows of any book already `expired`. It then deletes the link codes and device rows nothing needs any more, by the rules in
[Watch devices and link codes](#watch-devices-and-link-codes). Job rows are never deleted, so a
delivered watch book that has not been removed stays in the watch's library.

Cleanup is idempotent and refuses to remove paths outside `NUXT_STORAGE_ROOT`.

## Local Startup

Start the API:

```bash
npm run dev
```

Start the worker in another shell:

```bash
npm run worker:dev
```

Run cleanup once:

```bash
npm run cleanup:dev
```

Production worker JavaScript is generated by:

```bash
npm run build
npm run api:start
npm run worker:start
npm run cleanup:start
```

## Docker Startup

The Compose file starts one API service and one worker service from the same image:

```bash
docker compose up --build
```

The API service owns the image build. Worker and cleanup reference the same `chaptify:latest`
image with different commands, which avoids concurrent duplicate image exports during
`docker compose build`. All services mount the `chaptify-storage` volume at `/data/chaptify`. The
worker exposes no HTTP port. The API health check calls `/api/health`.

Repeatable local smoke checks are available with:

```bash
npm run smoke:docker
```

## Environment

Required production values:

- `NUXT_SITE_URL`: externally accessible origin used in email links (e.g. `https://chaptify.app`).
- `NUXT_STORAGE_ROOT`: writable shared API/worker storage root.
- `NUXT_MAILGUN_BASE_URL`
- `NUXT_MAILGUN_DOMAIN`
- `NUXT_MAILGUN_KEY`
- `NUXT_MAILGUN_SENDER`
- `NUXT_DOWNLOAD_SIGNING_SECRET`: server-only secret, at least 32 random characters, required for
  restart-safe emailed download links.

Operational defaults:

- `NUXT_MAX_UPLOAD_BYTES=1610612736`
- `NUXT_MAX_QUEUED_JOBS=10`
- `NUXT_MAX_CONCURRENT_UPLOADS=2`
- `NUXT_UPLOAD_IDLE_TIMEOUT_SECONDS=30`
- `NUXT_UPLOAD_MAX_SECONDS=7200`
- `NUXT_UPLOAD_MIN_BYTES_PER_SECOND=16384`
- `NUXT_PER_IP_UPLOAD_LIMIT=5`
- `NUXT_PER_IP_JOB_LIMIT=5`
- `NUXT_DOWNLOAD_RATE_LIMIT=30`
- `NUXT_STORAGE_RESERVATION_MULTIPLIER=4`
- `NUXT_STORAGE_RESERVATION_SAFETY_BYTES=268435456`
- `NUXT_STORAGE_RESERVATION_TTL_MINUTES=120`
- `NUXT_ORPHAN_JOB_DIRECTORY_MIN_AGE_MINUTES=30`
- `NUXT_CLEANUP_INTERVAL_SECONDS=300`
- `NUXT_BROWSER_DOWNLOAD_GRANT_LIFETIME_SECONDS=60`
- `NUXT_BROWSER_DOWNLOAD_GRANT_USED_GRACE_SECONDS=300`
- `NUXT_WORKER_CONCURRENCY=1`
- `NUXT_JOB_RETENTION_HOURS=12`
- `NUXT_MAX_AUDIOBOOK_DURATION_SECONDS=108000`
- `NUXT_MAX_CHAPTERS=300`
- `NUXT_FALLBACK_SEGMENT_SECONDS=1800`
- `NUXT_MIN_SEGMENTED_DURATION_SECONDS=3600`
- `NUXT_JOB_PROCESSING_TIMEOUT_SECONDS=14400`
- `NUXT_FFPROBE_TIMEOUT_SECONDS=30`
- `NUXT_FFMPEG_CHAPTER_TIMEOUT_SECONDS=1200`
- `NUXT_EMAIL_RETRY_ATTEMPTS=3`
- `NUXT_EMAIL_RETRY_BASE_DELAY_SECONDS=60`
- `NUXT_EMAIL_RETRY_MAX_DELAY_SECONDS=3600`
- `NUXT_CONTACT_RATE_LIMIT=5`
- `NUXT_WATCH_REGISTRATION_RATE_LIMIT=10`
- `NUXT_WATCH_LINK_CODE_RATE_LIMIT=10`
- `NUXT_WATCH_CODE_CHECK_RATE_LIMIT=20`
- `NUXT_WATCH_AUDIO_RATE_LIMIT=1000`
- `NUXT_WATCH_MAX_PENDING_BOOKS=2`
- `NUXT_WATCH_RETENTION_HOURS=168`
- `NUXT_WATCH_MAX_PART_SECONDS=3600`
- `NUXT_PUBLIC_WATCH_DELIVERY=false`

The privacy page promises that a watch book is deleted within 7 days, so production startup
(`validateProductionConfig`, run by `npm run api:start`, the worker and cleanup) refuses a
`NUXT_WATCH_RETENTION_HOURS` above 168. It also refuses a `NUXT_WATCH_MAX_PART_SECONDS` below 300
(5 minutes), because shorter parts multiply the files of one book past what a watch may fetch in
an hour (see [Watch-bound jobs](#watch-bound-jobs)). Outside production both only need to be
positive integers, like the other `NUXT_WATCH_*` values, which the config schema enforces in every
environment.

`NUXT_WATCH_CODE_CHECK_RATE_LIMIT` is the number of `POST /api/watch-codes/check` requests one IP
may make per hour. It is counted in memory, so it resets on restart, and it counts each address on
its own (IPv6 addresses are not grouped by /64).

`NUXT_PUBLIC_WATCH_DELIVERY` is the website switch for watch delivery. It is public (it reaches
the browser) and a boolean: `false` shows the "coming soon" interest checkbox and no watch code
field, `true` shows the code field and no checkbox. See
[Watch Delivery Switch and Demand Gate](#watch-delivery-switch-and-demand-gate).

Completion emails are sent only to the address submitted with the upload. There is deliberately no
BCC or operator-copy option: a copy of every completion email would put a plaintext recipient address
in a mailbox indefinitely, which would contradict the privacy claim that the address is deleted once
delivery is done.

`NUXT_CONTACT_RECIPIENT` is the operator inbox that receives contact-form submissions. When it is
unset, `POST /api/contact` fails with a generic delivery error and the rest of the app is
unaffected. Production start does not check it, but the takedown channel the privacy page promises
depends on it (and on Mailgun), so set it on any public deployment.

`NUXT_PUBLIC_CLOUDFLARE_BEACON_TOKEN` is optional and frontend-only: when set, the app embeds the
Cloudflare Web Analytics (RUM) beacon with this token (`app/app.vue`). The token is public by
design — it ends up in the served HTML. Leave blank to disable analytics (CI, smoke tests). Dev
mode (`npm run dev`) never loads the beacon even when the token is set, because Cloudflare's RUM
endpoint only accepts the site's registered production hostname.

`NUXT_SITE_URL` is deliberately distinct from Nuxt's reserved `NUXT_APP_BASE_URL` (the route path
prefix, `app.baseURL`). The reserved variable should stay unset unless the app is served under a
subpath; the site URL is only ever read by the backend to build absolute email links.

## Takedown Procedure

The privacy page promises that a copyright notice sent through the contact form (topic "Copyright
or takedown") gets any matching files still on the server deleted, and a reply. There is no admin
endpoint: the purge routes need the uploader's browser credential or the watch's token. The
operator works on the SQLite database and lets cleanup delete the files, which is the same path as
a normal expiry. Nothing in the storage folder is removed by hand.

The `sqlite3` CLI is not in the application image. Open it the way the backup does
([deployment.md](deployment.md), Phase 7), in a throwaway Alpine container with the storage volume
mounted (confirm the volume name with `docker volume ls` first). Writing while the services run is
safe (WAL mode).

```bash
docker run --rm -it -v chaptify_chaptify-storage:/data alpine:3.24 sh -c \
    "apk add --no-cache sqlite >/dev/null && sqlite3 /data/database/chaptify.sqlite"
```

1. **Find the job.** Only jobs that are `queued`, `processing` or `ready` still have files. ZIPs
   live 12 hours and watch books 7 days at most, so an older upload is already gone. The search
   is by words from the notice; `LIKE` ignores case for ASCII letters. `book_title` comes from the
   uploaded file name, `embedded_title` and `author` from the file's tags once the worker has
   probed it.

    ```sql
    SELECT j.public_job_id, j.status, j.kind, j.watch_device_id, j.expires_at,
           h.book_title, h.embedded_title, h.author, h.uploaded_at
    FROM jobs j
    LEFT JOIN upload_history h ON h.public_job_id = j.public_job_id
    WHERE j.status IN ('queued', 'processing', 'ready')
      AND (h.book_title LIKE '%dune%' OR h.embedded_title LIKE '%dune%' OR h.author LIKE '%dune%')
    ORDER BY j.created_at;
    ```

2. **Purge it.** Expire the ready job now. From this statement on, the emailed link, the browser
   download and the watch audio route all answer `404`. The next cleanup pass (the worker and the
   cleanup service each run one every `NUXT_CLEANUP_INTERVAL_SECONDS`, 5 minutes by default)
   deletes the files, sets the job to `expired` and releases its reservation. To not wait, run
   `docker compose restart cleanup`: cleanup runs once at start. The timestamp must keep this
   format (ISO, milliseconds, `Z`).

    ```sql
    UPDATE jobs SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE public_job_id = '<public_job_id>' AND status = 'ready';
    ```

    The statement matches only a `ready` job. A job still `queued` or `processing` has no output
    yet; run the statement again once it is ready. A job that fails loses its files in cleanup by
    itself. Afterwards the query from step 1 must no longer list the job: its status is `expired`,
    which cleanup sets only after the files are deleted.

    This deletes the server's copy only. Files a watch already downloaded stay on that watch, and
    a ZIP already downloaded stays with its user.

3. **Revoke a watch, if needed** (repeated notices about the same watch). `<id>` is the
   `watch_device_id` from step 1. This does what "Forget this watch" does: the watch's token stops
   working at once, its codes and chapter titles are deleted, the next cleanup pass purges its
   ready books, the worker purges a queued or processing one when its processing ends, and cleanup
   then deletes the device row. The watch app can register again as a new, empty watch; there is
   no ban, because a watch has no identity beyond its token.

    ```sql
    BEGIN IMMEDIATE;
    UPDATE watch_devices SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE id = <id> AND revoked_at IS NULL;
    DELETE FROM watch_link_codes WHERE device_id = <id>;
    DELETE FROM watch_chapters WHERE device_id = <id>;
    COMMIT;
    ```

4. **Reply** to the address in the notice.

The notice only arrives if `NUXT_CONTACT_RECIPIENT` and Mailgun are configured; otherwise the
contact form answers `502` and nothing is stored.

## Operational Assumptions

This backend is designed for one API instance and one worker service sharing one SQLite database
and local storage volume on a small VPS. In-memory or local limits are not distributed across
multiple hosts.

### Database backups

The SQLite database is the only state worth backing up: job files are temporary by design, but
`upload_history` is permanent data and jobs in flight are lost with the database. The database
runs in WAL mode, so never copy the `.sqlite` file directly while the services are running — use
SQLite's online backup instead, which is safe under concurrent writers:

```bash
# e.g. nightly via cron on the VPS; then ship the snapshot off the machine
sqlite3 /data/chaptify/database/chaptify.sqlite \
    ".backup '/backups/chaptify-$(date +%F).sqlite'"
```

Inside the Compose deployment the same command can run through the API container
(`docker compose exec chaptify ...`) with a backup directory mounted alongside the storage
volume. Restoring is copying a snapshot back to `database/chaptify.sqlite` while all services
are stopped.

Durable controls include queued/processing capacity, job state, retry state, signed email-link
verification inputs, expiration state, and storage reservations in SQLite. Storage reservations are
created atomically before a job is accepted and account for source bytes, generated chapters,
partial/final ZIP output, and a safety margin. They survive API restart and are released on
rejection, failure cleanup, expiration cleanup, or abandoned-reservation recovery, and for a
watch-bound job as soon as it is ready. In-memory
controls include active upload slots, per-IP upload/job counters, download request counters, and
the watch counters (registrations, link codes, code checks, audio files);
they reset on process restart and are intended as single-instance abuse dampening, not distributed
rate limiting.

Forwarded headers are not trusted by default. Deployment behind a reverse proxy or CDN will need an
explicit trusted-proxy policy before `X-Forwarded-*` style headers are used for client identity.
