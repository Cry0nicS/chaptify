import type Database from "better-sqlite3";
import type {BackendConfig} from "./config";
import {Buffer} from "node:buffer";
import {stat} from "node:fs/promises";
import {join} from "node:path";
import {purgeJob} from "./cleanup";
import {createJobRepository, WATCH_BOOK_DELIVERED} from "./database";
import {PublicJobError} from "./errors";
import {createPublicId, createWatchDeviceToken, createWatchLinkCode, hashWatchSecret} from "./ids";
import {ensurePathInside} from "./paths";
import {checkWatchAudioRateLimit} from "./rate-limits";
import {cleanupJobFiles} from "./storage";

export const WATCH_LINK_CODE_LIFETIME_MS = 10 * 60 * 1000;

/** A watch that presented a valid, unrevoked bearer token. */
export interface WatchDevice {
    id: number;
    deviceId: string;
}

/**
 * Budget for one serialized page. Watches fail with "response too large" around a few KB
 * (research note, section 8), so pages are cut by bytes, not by item count.
 */
export const WATCH_PAGE_BUDGET_BYTES = 3_500;
// Bounds one item, so even a single item with multi-byte text fits a page.
const MAX_TEXT_CHARACTERS = 255;

const clip = (text: string | null) =>
    text === null ? null : Array.from(text).slice(0, MAX_TEXT_CHARACTERS).join("");

/**
 * Cuts a page from `rows`, the items after the requested cursor in cursor order. `next` is the
 * cursor (row id) of the page's last item, or null on the last page. A cursor rather than an
 * offset, so removing or adding an item between two page reads never skips another one.
 */
const paginate = <T>(rows: {cursor: number; item: T}[]) => {
    const page: T[] = [];
    let bytes = 0;
    for (const [index, {item}] of rows.entries()) {
        bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
        if (bytes > WATCH_PAGE_BUDGET_BYTES && page.length > 0) {
            return {page, next: rows[index - 1]!.cursor};
        }
        page.push(item);
    }

    return {page, next: null};
};

const WATCH_BOOK_STATUS = {
    queued: "preparing",
    processing: "preparing",
    ready: "ready",
    failed: "failed",
    expired: "expired"
} as const;

type BookRow = {
    internal_id: string;
    status: keyof typeof WATCH_BOOK_STATUS;
    expires_at: string | null;
    delivered: number;
};

/**
 * Acknowledged wins over the job status: the watch keeps its copy after the server purge. A ready
 * book past its expiry is already `expired`, as the audio route stops serving it at that moment,
 * not at the next cleanup pass.
 */
const bookStatus = (book: Pick<BookRow, "status" | "expires_at" | "delivered">, now: Date) => {
    if (book.delivered) {
        return "delivered";
    }

    const held = book.expires_at !== null && book.expires_at > now.toISOString();

    return book.status === "ready" && !held ? "expired" : WATCH_BOOK_STATUS[book.status];
};

const rowToDevice = (row: {id: number; public_device_id: string}): WatchDevice => ({
    id: row.id,
    deviceId: row.public_device_id
});

/**
 * The watch library service: the one seam behind every `/api/watch/*` route. Route handlers only
 * parse the request and map results to HTTP; device identity, link codes and (in later tickets)
 * the per-device book library all live here.
 */
export const createWatchLibrary = (
    database: Database.Database,
    config: Pick<BackendConfig, "storageRoot" | "watchMaxPendingBooks" | "watchAudioRateLimit">
) => {
    const insertDevice = database.prepare(
        "INSERT INTO watch_devices (public_device_id, token_hash, created_at) VALUES (?, ?, ?)"
    );
    const touchDevice = database.prepare(`
        UPDATE watch_devices SET last_seen_at = ?
        WHERE token_hash = ? AND revoked_at IS NULL
        RETURNING id, public_device_id
    `);
    const revokeDeviceStatement = database.prepare(
        "UPDATE watch_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL"
    );
    const deleteDeviceCodes = database.prepare("DELETE FROM watch_link_codes WHERE device_id = ?");
    const deleteDeviceChapters = database.prepare("DELETE FROM watch_chapters WHERE device_id = ?");
    const insertCode = database.prepare(
        "INSERT INTO watch_link_codes (code_hash, device_id, created_at, expires_at) VALUES (?, ?, ?, ?)"
    );
    // Shared by the claim and the pre-upload check, so the two cannot drift apart.
    const CLAIMABLE = `code_hash = ?
        AND used_at IS NULL
        AND expires_at > ?
        AND device_id IN (SELECT id FROM watch_devices WHERE revoked_at IS NULL)`;
    // One statement, so two concurrent claims of the same code cannot both succeed.
    const claimCode = database.prepare(
        `UPDATE watch_link_codes SET used_at = ? WHERE ${CLAIMABLE} RETURNING device_id`
    );
    const findClaimableCode = database.prepare(
        `SELECT device_id FROM watch_link_codes WHERE ${CLAIMABLE}`
    );
    const getDeviceById = database.prepare(
        "SELECT id, public_device_id FROM watch_devices WHERE id = ?"
    );
    // Books the watch still expects. An acknowledged book stops counting at once, even while its
    // purge is still pending; removing one hides it.
    const countPendingBooks = database.prepare(`
        SELECT COUNT(*) AS count FROM jobs j
        WHERE j.watch_device_id = ? AND j.status IN ('queued', 'processing', 'ready')
            AND j.watch_removed_at IS NULL AND NOT ${WATCH_BOOK_DELIVERED}
    `);

    const listPendingBooks = database.prepare(`
        SELECT internal_id FROM jobs
        WHERE watch_device_id = ? AND status IN ('queued', 'ready')
        ORDER BY id
    `);

    const listBooks = database.prepare(`
        SELECT j.id AS cursor, j.public_job_id AS id,
            COALESCE(h.embedded_title, h.book_title, j.display_filename) AS title,
            h.author AS author,
            j.status AS status,
            j.expires_at AS expires_at,
            ${WATCH_BOOK_DELIVERED} AS delivered,
            (SELECT COUNT(*) FROM watch_chapters c WHERE c.job_internal_id = j.internal_id) AS files
        FROM jobs j
        LEFT JOIN upload_history h ON h.public_job_id = j.public_job_id
        WHERE j.watch_device_id = ? AND j.watch_removed_at IS NULL AND j.id > ?
        ORDER BY j.id
    `);

    const findBook = database.prepare(`
        SELECT j.internal_id, j.status, j.expires_at, ${WATCH_BOOK_DELIVERED} AS delivered FROM jobs j
        WHERE j.public_job_id = ? AND j.watch_device_id = ?
    `);
    const markRemoved = database.prepare(
        "UPDATE jobs SET watch_removed_at = COALESCE(watch_removed_at, ?) WHERE internal_id = ?"
    );
    const markDelivered = database.prepare(`
        UPDATE watch_chapters SET delivered_at = ?
        WHERE job_internal_id = ? AND delivered_at IS NULL
            AND public_chapter_id IN (SELECT value FROM json_each(?))
    `);
    // Rows are inserted in playback order, so the row id is both the cursor and the order. Qualified,
    // as a bare `id` here would mean the `public_chapter_id AS id` output column.
    const listFiles = database.prepare(`
        SELECT c.id AS cursor, c.public_chapter_id AS id, c.chapter_index AS i, c.part_index AS p,
            c.title AS t, c.duration_seconds AS d, c.size_bytes AS b
        FROM watch_chapters c
        WHERE c.job_internal_id = ? AND c.id > ?
        ORDER BY c.id
    `);

    // Only while the book's files are held: a ready, unexpired job the watch has not acknowledged
    // (an acknowledged book whose purge failed stays ready until cleanup retries it).
    const findHeldFile = database.prepare(`
        SELECT c.relative_path FROM watch_chapters c
        JOIN jobs j ON j.internal_id = c.job_internal_id
        WHERE c.public_chapter_id = ? AND c.device_id = ? AND j.watch_device_id = c.device_id
            AND j.status = 'ready' AND j.expires_at > ? AND NOT ${WATCH_BOOK_DELIVERED}
    `);

    const jobs = createJobRepository(database);

    /**
     * Purges a book whose files are still held. A ready book goes through the same path as the
     * user's delete. A queued book leaves the queue first and loses its files second, so the
     * worker cannot claim a job whose files are being deleted. A book mid-processing is left alone
     * (the worker would recreate its files); the worker purges it once processing ends.
     */
    const purgeHeldBook = async (internalId: string, now: Date) => {
        const job = jobs.findByInternalId(internalId);
        if (job?.status === "ready") {
            await purgeJob(config.storageRoot, jobs, job, now.toISOString());
        } else if (
            job?.status === "queued" &&
            jobs.markExpired(internalId, now.toISOString(), "queued")
        ) {
            jobs.releaseStorageReservation(internalId, now.toISOString());
            await cleanupJobFiles(config.storageRoot, internalId);
        }
    };

    const hashCode = (code: string) => hashWatchSecret(code.trim().toUpperCase());

    const requireLibraryRoom = (deviceId: number) => {
        const {count} = countPendingBooks.get(deviceId) as {count: number};
        if (count >= config.watchMaxPendingBooks) {
            throw new PublicJobError("WATCH_LIBRARY_FULL");
        }
    };

    // `validAt` is when the code must still be unexpired: an upload's start, not its end.
    const claimLinkCode = (code: string, now: Date, validAt = now): WatchDevice | null => {
        const claimed = claimCode.get(now.toISOString(), hashCode(code), validAt.toISOString()) as
            {device_id: number} | undefined;

        if (!claimed) {
            return null;
        }

        return rowToDevice(
            getDeviceById.get(claimed.device_id) as {id: number; public_device_id: string}
        );
    };

    // A thrown error rolls the claim back, so a refused upload does not burn the code.
    const claimLinkCodeForUpload = database.transaction(
        (code: string, now: Date, uploadStartedAt: Date) => {
            const device = claimLinkCode(code, now, uploadStartedAt);

            if (!device) {
                throw new PublicJobError("WATCH_CODE_INVALID");
            }

            requireLibraryRoom(device.id);

            return device;
        }
    );

    // The token and everything stored for the watch besides its books go in one step.
    const forgetDevice = database.transaction((deviceId: number, now: string) => {
        revokeDeviceStatement.run(now, deviceId);
        deleteDeviceCodes.run(deviceId);
        deleteDeviceChapters.run(deviceId);
    });

    return {
        /** Returns the raw token exactly once; only its hash is stored. */
        registerDevice(now = new Date()) {
            const deviceId = createPublicId();
            const token = createWatchDeviceToken();
            insertDevice.run(deviceId, hashWatchSecret(token), now.toISOString());

            return {deviceId, token};
        },

        /** Resolves a bearer token to its device, or null when missing, unknown or revoked. */
        authenticateDevice(token: string | null | undefined, now = new Date()): WatchDevice | null {
            if (!token) {
                return null;
            }

            const row = touchDevice.get(now.toISOString(), hashWatchSecret(token)) as
                {id: number; public_device_id: string} | undefined;

            return row ? rowToDevice(row) : null;
        },

        /**
         * A code for the watch to display and the user to type into the upload form. Only its hash
         * is stored. A collision with a stored hash fails the unique index (a 500 the watch retries)
         * rather than ever letting one code point at two devices.
         */
        issueLinkCode(device: WatchDevice, now = new Date()) {
            const code = createWatchLinkCode();
            const expiresAt = new Date(now.getTime() + WATCH_LINK_CODE_LIFETIME_MS).toISOString();
            insertCode.run(hashWatchSecret(code), device.id, now.toISOString(), expiresAt);

            return {code, expiresAt};
        },

        /**
         * Atomically marks a code used and returns its device, or null when the code is unknown,
         * already used, expired or belongs to a revoked device.
         */
        claimLinkCode(code: string, now = new Date()): WatchDevice | null {
            return claimLinkCode(code, now);
        },

        /**
         * Claims the code an upload carries, for linking the new job to its watch. The code need
         * only be unexpired at `uploadStartedAt`, so a large upload outlasting the code's 10 minutes
         * still links. Throws `WATCH_CODE_INVALID` for an unusable code and `WATCH_LIBRARY_FULL`
         * when the watch already holds `watchMaxPendingBooks` unacknowledged books; either way the
         * code stays unclaimed. Call it in the same transaction as the job insert, so a failed
         * insert un-claims it too.
         */
        claimLinkCodeForUpload(code: string, now = new Date(), uploadStartedAt = now): WatchDevice {
            return claimLinkCodeForUpload(code, now, uploadStartedAt);
        },

        /**
         * `POST /api/watch-codes/check`: throws what claiming the code for an upload starting now
         * would throw (`WATCH_CODE_INVALID`, `WATCH_LIBRARY_FULL`) and changes nothing. Only a
         * hint for the upload form: the claim at job creation stays the final check.
         */
        checkLinkCode(code: string, now = new Date()): void {
            const claimable = findClaimableCode.get(hashCode(code), now.toISOString()) as
                {device_id: number} | undefined;
            if (!claimable) {
                throw new PublicJobError("WATCH_CODE_INVALID");
            }

            requireLibraryRoom(claimable.device_id);
        },

        /**
         * `GET /api/watch/library`: the device's books, oldest first, after `cursor` (0 for the
         * first page, then the `next` a previous page returned).
         */
        listLibrary(device: WatchDevice, cursor: number, now = new Date()) {
            const books = (
                listBooks.all(device.id, cursor) as {
                    cursor: number;
                    id: string;
                    title: string;
                    author: string | null;
                    status: keyof typeof WATCH_BOOK_STATUS;
                    expires_at: string | null;
                    delivered: number;
                    files: number;
                }[]
            ).map((book) => ({
                cursor: book.cursor,
                item: {
                    id: book.id,
                    t: clip(book.title),
                    a: clip(book.author),
                    s: bookStatus(book, now),
                    n: book.files
                }
            }));
            const {page: b, next} = paginate(books);

            return {b, next};
        },

        /**
         * `GET /api/watch/books/:bookId/chapters`: one book's files in playback order after `cursor`
         * (as for the library), or null when the book is not this device's (a 404, so book ids
         * cannot be probed).
         */
        listChapters(device: WatchDevice, bookId: string, cursor: number) {
            const book = findBook.get(bookId, device.id) as BookRow | undefined;
            if (!book) {
                return null;
            }

            const files = (
                listFiles.all(book.internal_id, cursor) as {
                    cursor: number;
                    id: string;
                    i: number;
                    p: number;
                    t: string;
                    d: number;
                    b: number;
                }[]
            ).map(({cursor: fileCursor, ...file}) => ({
                cursor: fileCursor,
                item: {...file, t: clip(file.t)!}
            }));
            const {page: c, next} = paginate(files);

            return {c, next};
        },

        /**
         * `GET /api/watch/chapters/:chapterId/audio`: the file to stream and its exact size, null
         * when it is not this device's or no longer held, or "rate-limited" past the device's
         * hourly audio limit. Re-fetchable until the book is purged.
         */
        async openChapterAudio(device: WatchDevice, chapterId: string, now = new Date()) {
            if (
                !checkWatchAudioRateLimit(
                    device.deviceId,
                    config.watchAudioRateLimit,
                    60 * 60 * 1000
                )
            ) {
                return "rate-limited" as const;
            }

            const file = findHeldFile.get(chapterId, device.id, now.toISOString()) as
                {relative_path: string} | undefined;
            if (!file) {
                return null;
            }

            const path = ensurePathInside(
                config.storageRoot,
                join(config.storageRoot, file.relative_path)
            );
            try {
                return {path, size: (await stat(path)).size};
            } catch {
                return null;
            }
        },

        /**
         * `POST /api/watch/books/:bookId/synced`: records the files the watch confirms it has. Once
         * every file is delivered the book is purged and stays listed as `delivered`. Idempotent;
         * null when the book is not this device's.
         */
        async acknowledgeBook(
            device: WatchDevice,
            bookId: string,
            chapterIds: string[],
            now = new Date()
        ) {
            const book = findBook.get(bookId, device.id) as BookRow | undefined;
            if (!book) {
                return null;
            }

            markDelivered.run(now.toISOString(), book.internal_id, JSON.stringify(chapterIds));
            const updated = findBook.get(bookId, device.id) as BookRow;
            if (updated.delivered) {
                // The acknowledgement is stored and the audio no longer served, so a failed purge
                // is cleanup's to retry, not an error for the watch.
                try {
                    await purgeHeldBook(book.internal_id, now);
                } catch (error) {
                    console.warn("Purge failed for an acknowledged watch book", {
                        error: String(error)
                    });
                }
            }

            return {s: bookStatus(updated, now)};
        },

        /**
         * `POST /api/watch/books/:bookId/remove`: drops the book from the library, deletes its file
         * rows (chapter titles) and purges its files if they are still held. Idempotent; null when
         * the book is not this device's.
         */
        async removeBook(device: WatchDevice, bookId: string, now = new Date()) {
            const book = findBook.get(bookId, device.id) as BookRow | undefined;
            if (!book) {
                return null;
            }

            markRemoved.run(now.toISOString(), book.internal_id);
            jobs.deleteWatchChapters(book.internal_id);
            await purgeHeldBook(book.internal_id, now);

            return {status: "removed" as const};
        },

        /**
         * "Forget this watch": the token stops working, the watch's link codes and file rows
         * (chapter titles) are deleted, and every book it has not acknowledged is purged. Cleanup
         * deletes the device row once none of its books is still queued, processing or ready.
         */
        async revokeDevice(device: WatchDevice, now = new Date()) {
            forgetDevice(device.id, now.toISOString());
            for (const {internal_id} of listPendingBooks.all(device.id) as {
                internal_id: string;
            }[]) {
                // The watch cannot retry (its token is gone), so one failed purge must not keep
                // the other books; cleanup retries the one that failed.
                try {
                    await purgeHeldBook(internal_id, now);
                } catch (error) {
                    console.warn("Purge failed for a forgotten watch's book", {
                        error: String(error)
                    });
                }
            }
        }
    };
};

export type WatchLibrary = ReturnType<typeof createWatchLibrary>;
