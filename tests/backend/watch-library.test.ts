import type {BackendConfig} from "../../server/utils/backend/config";
import type {CreateJobInput, JobRepository} from "../../server/utils/backend/database";
import {Buffer} from "node:buffer";
import {access, mkdir, readFile, writeFile} from "node:fs/promises";
import {dirname, join} from "node:path";
import {describe, expect, it, vi} from "vitest";
import {purgeJob, runCleanup} from "../../server/utils/backend/cleanup";
import {toPublicJobStatus} from "../../server/utils/backend/database";
import {createWatchLibrary} from "../../server/utils/backend/watch-library";
import {createRepository, makeConfig, registerBackendTestHooks} from "./helpers";

registerBackendTestHooks();

const createLibrary = async () => {
    const {storageRoot, database} = await createRepository();

    return {database, library: createWatchLibrary(database, makeConfig(storageRoot))};
};

describe("watch library: devices", () => {
    it("registers a device whose token authenticates it", async () => {
        const {library} = await createLibrary();

        const {deviceId, token} = library.registerDevice();

        expect(token.length).toBeGreaterThanOrEqual(40);
        expect(library.authenticateDevice(token)?.deviceId).toBe(deviceId);
    });

    it("rejects a missing or unknown token", async () => {
        const {library} = await createLibrary();
        library.registerDevice();

        expect(library.authenticateDevice(undefined)).toBeNull();
        expect(library.authenticateDevice("")).toBeNull();
        expect(library.authenticateDevice("not-a-real-token")).toBeNull();
    });

    it("stops accepting a token once its device is revoked", async () => {
        const {library} = await createLibrary();
        const {token} = library.registerDevice();
        const other = library.registerDevice();

        await library.revokeDevice(library.authenticateDevice(token)!);

        expect(library.authenticateDevice(token)).toBeNull();
        expect(library.authenticateDevice(other.token)?.deviceId).toBe(other.deviceId);
    });
});

describe("watch library: link codes", () => {
    const issuedAt = new Date("2026-12-15T10:00:00.000Z");

    const registerAndIssue = async () => {
        const {database, library} = await createLibrary();
        const {deviceId, token} = library.registerDevice(issuedAt);
        const device = library.authenticateDevice(token, issuedAt)!;
        const issued = library.issueLinkCode(device, issuedAt);

        return {database, library, deviceId, token, device, issued};
    };

    it("issues a short unambiguous code that expires after ten minutes", async () => {
        const {issued} = await registerAndIssue();

        expect(issued.code).toMatch(/^[A-HJKMNP-Z2-9]{6}$/);
        expect(issued.expiresAt).toBe("2026-12-15T10:10:00.000Z");
    });

    it("links a claimed code to its device exactly once", async () => {
        const {library, deviceId, issued} = await registerAndIssue();
        const claimAt = new Date("2026-12-15T10:05:00.000Z");

        expect(library.claimLinkCode(issued.code, claimAt)?.deviceId).toBe(deviceId);
        expect(library.claimLinkCode(issued.code, claimAt)).toBeNull();
    });

    it("refuses a code once it has expired", async () => {
        const {library, issued} = await registerAndIssue();

        expect(library.claimLinkCode(issued.code, new Date("2026-12-15T10:10:00.000Z"))).toBeNull();
    });

    it("refuses a code whose device was revoked", async () => {
        const {library, device, issued} = await registerAndIssue();

        await library.revokeDevice(device, issuedAt);

        expect(library.claimLinkCode(issued.code, issuedAt)).toBeNull();
    });

    it("accepts the code as a person might type it", async () => {
        const {library, deviceId, issued} = await registerAndIssue();

        expect(library.claimLinkCode(` ${issued.code.toLowerCase()} `, issuedAt)?.deviceId).toBe(
            deviceId
        );
    });

    it("never stores the raw token or code", async () => {
        const {database, token, issued} = await registerAndIssue();
        const stored = JSON.stringify([
            database.prepare("SELECT * FROM watch_devices").all(),
            database.prepare("SELECT * FROM watch_link_codes").all()
        ]);

        expect(stored).not.toContain(token);
        expect(stored).not.toContain(issued.code);
    });
});

describe("watch library: linking an upload", () => {
    const now = new Date("2026-12-15T10:00:00.000Z");

    const setUp = async () => {
        const {storageRoot, database, jobs} = await createRepository();
        const library = createWatchLibrary(database, makeConfig(storageRoot));
        const {token} = library.registerDevice(now);
        const device = library.authenticateDevice(token, now)!;

        return {database, jobs, library, device, token};
    };

    let jobCount = 0;
    const jobInput = (watchDeviceId: number | null): CreateJobInput => {
        jobCount += 1;

        return {
            publicJobId: `public-job-${jobCount}-padding`,
            internalId: `internal-job-${jobCount}`,
            kind: "split",
            displayFilename: "Book.m4b",
            sourceFormat: "m4b",
            outputFormat: "m4b",
            fileSize: 100,
            email: "reader@example.test",
            sourcePath: "/storage/jobs/source.m4b",
            createdAt: now.toISOString(),
            browserJobAccessTokenHash: "browser-token-hash",
            splitWithoutChapters: false,
            watchDeviceId
        };
    };

    const createJob = (jobs: JobRepository, watchDeviceId: number | null) => {
        const input = jobInput(watchDeviceId);
        jobs.createJobIfCapacity(input, 10);

        return jobs.findByPublicId(input.publicJobId)!;
    };

    it("links a job created with a claimed code to its watch, without leaking device data", async () => {
        const {jobs, library, device, token} = await setUp();
        const {code} = library.issueLinkCode(device, now);

        const job = createJob(jobs, library.claimLinkCodeForUpload(code, now).id);
        const status = JSON.stringify(toPublicJobStatus(job));

        expect(toPublicJobStatus(job).watchBound).toBe(true);
        expect(status).not.toContain(device.deviceId);
        expect(status).not.toContain(token);
        expect(status).not.toContain(code);
        expect(status).not.toMatch(/device/i);
    });

    it("refuses a further book once the watch holds the maximum pending, keeping the code", async () => {
        const {jobs, library, device} = await setUp();
        for (let book = 0; book < 2; book += 1) {
            createJob(
                jobs,
                library.claimLinkCodeForUpload(library.issueLinkCode(device, now).code, now).id
            );
        }
        const {code} = library.issueLinkCode(device, now);

        expect(() => library.claimLinkCodeForUpload(code, now)).toThrow(
            expect.objectContaining({code: "WATCH_LIBRARY_FULL"})
        );

        // A book that left the pending set (here: failed) frees a slot, and the refused code still works.
        jobs.markFailed(
            jobs.findByPublicId(`public-job-${jobCount}-padding`)!.internalId,
            "PROCESSING_FAILED",
            "x",
            now.toISOString()
        );
        expect(library.claimLinkCodeForUpload(code, now).id).toBe(device.id);
    });

    it("frees a slot when a book is removed from the watch while still processing", async () => {
        const {jobs, library, device} = await setUp();
        const books = [0, 1].map(() =>
            createJob(
                jobs,
                library.claimLinkCodeForUpload(library.issueLinkCode(device, now).code, now).id
            )
        );
        jobs.claimQueuedJob(now.toISOString());

        await library.removeBook(device, books[0]!.publicJobId, now);

        expect(jobs.findByPublicId(books[0]!.publicJobId)?.status).toBe("processing");
        const {code} = library.issueLinkCode(device, now);
        expect(library.claimLinkCodeForUpload(code, now).id).toBe(device.id);
    });

    it("accepts a code that was valid when a long upload started, however long it took", async () => {
        const {library, device} = await setUp();
        const finishedAt = new Date("2026-12-15T11:30:00.000Z");
        const startedInTime = library.issueLinkCode(device, now).code;
        const startedLate = library.issueLinkCode(device, now).code;

        expect(
            library.claimLinkCodeForUpload(
                startedInTime,
                finishedAt,
                new Date("2026-12-15T10:09:00.000Z")
            ).id
        ).toBe(device.id);
        expect(() =>
            library.claimLinkCodeForUpload(
                startedLate,
                finishedAt,
                new Date("2026-12-15T10:10:00.000Z")
            )
        ).toThrow(expect.objectContaining({code: "WATCH_CODE_INVALID"}));
    });

    it("leaves a job created without a code unlinked", async () => {
        const {jobs} = await setUp();

        expect(toPublicJobStatus(createJob(jobs, null)).watchBound).toBe(false);
    });

    it("rejects an unknown, used or expired code as WATCH_CODE_INVALID", async () => {
        const {library, device} = await setUp();
        const used = library.issueLinkCode(device, now).code;
        library.claimLinkCodeForUpload(used, now);
        const expired = library.issueLinkCode(device, now).code;

        expect(() => library.claimLinkCodeForUpload("ZZZZZZ", now)).toThrow(
            expect.objectContaining({code: "WATCH_CODE_INVALID"})
        );
        expect(() => library.claimLinkCodeForUpload(used, now)).toThrow(
            expect.objectContaining({code: "WATCH_CODE_INVALID"})
        );
        expect(() =>
            library.claimLinkCodeForUpload(expired, new Date("2026-12-15T10:11:00.000Z"))
        ).toThrow(expect.objectContaining({code: "WATCH_CODE_INVALID"}));
    });

    it("checks a code before the upload without claiming it or changing anything", async () => {
        const {database, library, device} = await setUp();
        const {code} = library.issueLinkCode(device, now);
        const stored = () =>
            JSON.stringify(
                ["watch_link_codes", "watch_devices", "jobs"].map((table) =>
                    database.prepare(`SELECT * FROM ${table}`).all()
                )
            );
        const before = stored();

        expect(library.checkLinkCode(code, now)).toBeUndefined();
        expect(library.checkLinkCode(` ${code.toLowerCase()} `, now)).toBeUndefined();

        expect(stored()).toBe(before);
        expect(library.claimLinkCodeForUpload(code, now).id).toBe(device.id);
    });

    it("refuses an unknown, used or expired code, or a forgotten watch's, at the check", async () => {
        const {library, device} = await setUp();
        const used = library.issueLinkCode(device, now).code;
        library.claimLinkCodeForUpload(used, now);
        const expired = library.issueLinkCode(device, now).code;
        const invalid = expect.objectContaining({code: "WATCH_CODE_INVALID"});

        expect(() => library.checkLinkCode("ZZZZZZ", now)).toThrow(invalid);
        expect(() => library.checkLinkCode(used, now)).toThrow(invalid);
        expect(() => library.checkLinkCode(expired, new Date("2026-12-15T10:10:00.000Z"))).toThrow(
            invalid
        );

        const other = library.authenticateDevice(library.registerDevice(now).token, now)!;
        const revoked = library.issueLinkCode(other, now).code;
        await library.revokeDevice(other, now);
        expect(() => library.checkLinkCode(revoked, now)).toThrow(invalid);
    });

    it("refuses a code for a full library at the check, and leaves the code usable", async () => {
        const {jobs, library, device} = await setUp();
        for (let book = 0; book < 2; book += 1) {
            createJob(
                jobs,
                library.claimLinkCodeForUpload(library.issueLinkCode(device, now).code, now).id
            );
        }
        const {code} = library.issueLinkCode(device, now);

        expect(() => library.checkLinkCode(code, now)).toThrow(
            expect.objectContaining({code: "WATCH_LIBRARY_FULL"})
        );

        jobs.markFailed(
            jobs.findByPublicId(`public-job-${jobCount}-padding`)!.internalId,
            "PROCESSING_FAILED",
            "x",
            now.toISOString()
        );
        expect(library.checkLinkCode(code, now)).toBeUndefined();
        expect(library.claimLinkCodeForUpload(code, now).id).toBe(device.id);
    });
});

describe("watch library: reading", () => {
    const now = new Date("2026-12-15T10:00:00.000Z");
    const later = new Date("2026-12-16T10:00:00.000Z").toISOString();

    // The current test's storage root, so ready books point at a real output directory.
    let root = "";
    const setUp = async (overrides: Partial<BackendConfig> = {}) => {
        const {storageRoot, database, jobs} = await createRepository();
        root = storageRoot;
        const library = createWatchLibrary(database, {...makeConfig(storageRoot), ...overrides});
        const register = () => library.authenticateDevice(library.registerDevice(now).token, now)!;

        return {storageRoot, database, jobs, library, device: register(), other: register()};
    };

    let bookCount = 0;
    /** A watch-bound book in the given state; ready books get their file rows. */
    const addBook = (
        jobs: JobRepository,
        deviceId: number,
        status: "queued" | "processing" | "ready" | "failed" | "expired",
        {title = "Book", files = 0, fileTitle = "Chapter"} = {}
    ) => {
        bookCount += 1;
        const internalId = `book-${bookCount}`;
        jobs.createJob({
            publicJobId: `book-public-${bookCount}-padding`,
            internalId,
            kind: "split",
            displayFilename: `${title}.m4b`,
            sourceFormat: "m4b",
            outputFormat: "m4b",
            fileSize: 100,
            email: "reader@example.test",
            sourcePath: "/storage/jobs/source.m4b",
            createdAt: new Date(now.getTime() + bookCount).toISOString(),
            browserJobAccessTokenHash: "browser-token-hash",
            splitWithoutChapters: false,
            watchDeviceId: deviceId
        });
        if (status !== "queued") {
            jobs.claimQueuedJob(now.toISOString());
        }
        jobs.recordWatchChapters(
            internalId,
            deviceId,
            Array.from({length: files}, (_, index) => ({
                chapterIndex: index,
                partIndex: 0,
                title: fileTitle,
                durationSeconds: 3599.5,
                sizeBytes: 57_600_000,
                relativePath: `jobs/${internalId}/output/${index}.mp3`
            }))
        );
        if (status === "ready" || status === "expired") {
            jobs.markReady(
                internalId,
                join(root, "jobs", internalId, "output"),
                null,
                now.toISOString(),
                later
            );
        }
        if (status === "failed") {
            jobs.markFailed(internalId, "PROCESSING_FAILED", "x", now.toISOString());
        }
        if (status === "expired") {
            jobs.markExpired(internalId, now.toISOString());
        }

        return `book-public-${bookCount}-padding`;
    };

    it("lists the device's books with their derived status and file count", async () => {
        const {jobs, library, device, other} = await setUp();
        const processing = addBook(jobs, device.id, "processing", {title: "Processing"});
        const ready = addBook(jobs, device.id, "ready", {title: "Ready", files: 3});
        const failed = addBook(jobs, device.id, "failed", {title: "Failed"});
        const expired = addBook(jobs, device.id, "expired", {title: "Expired", files: 2});
        addBook(jobs, other.id, "ready", {title: "Not mine", files: 1});
        // Last: the fixture claims the oldest queued job to move the others along.
        const queued = addBook(jobs, device.id, "queued", {title: "Queued"});
        jobs.recordHistoryInspection(ready, {
            durationSeconds: 10,
            chapterCount: 3,
            author: "An Author",
            embeddedTitle: "Embedded Title",
            segmented: false
        });

        expect(library.listLibrary(device, 0, now)).toEqual({
            b: [
                {id: processing, t: "Processing", a: null, s: "preparing", n: 0},
                {id: ready, t: "Embedded Title", a: "An Author", s: "ready", n: 3},
                {id: failed, t: "Failed", a: null, s: "failed", n: 0},
                {id: expired, t: "Expired", a: null, s: "expired", n: 2},
                {id: queued, t: "Queued", a: null, s: "preparing", n: 0}
            ],
            next: null
        });
    });

    it("lists a book's files in playback order, with indexes as stored", async () => {
        const {jobs, library, device} = await setUp();
        const book = addBook(jobs, device.id, "ready", {files: 2, fileTitle: "Intro"});
        const [first, second] = jobs.listWatchChapters(jobs.findByPublicId(book)!.internalId);

        expect(library.listChapters(device, book, 0)).toEqual({
            c: [
                {id: first!.chapterId, i: 0, p: 0, t: "Intro", d: 3599.5, b: 57_600_000},
                {id: second!.chapterId, i: 1, p: 0, t: "Intro", d: 3599.5, b: 57_600_000}
            ],
            next: null
        });
    });

    it("answers another device's book or an unknown id as not found", async () => {
        const {jobs, library, device, other} = await setUp();
        const book = addBook(jobs, device.id, "ready", {files: 1});

        expect(library.listChapters(other, book, 0)).toBeNull();
        expect(library.listChapters(device, "no-such-book", 0)).toBeNull();
    });

    it("keeps every page under 4 KB with 255-character titles, and paging reaches every item", async () => {
        const {jobs, library, device} = await setUp();
        // Four-byte characters: the worst case for a title's serialized size.
        const longText = "📚".repeat(255);
        const books: string[] = [];
        for (let count = 0; count < 12; count += 1) {
            const book = addBook(jobs, device.id, "failed", {title: longText});
            jobs.recordHistoryInspection(book, {
                durationSeconds: 10,
                chapterCount: 1,
                author: longText,
                embeddedTitle: null,
                segmented: false
            });
            books.push(book);
        }
        const big = addBook(jobs, device.id, "ready", {files: 60, fileTitle: longText});
        books.push(big);

        const readAll = <T>(read: (page: number) => {items: T[]; next: number | null}) => {
            const items: T[] = [];
            let page: number | null = 0;
            while (page !== null) {
                const result = read(page);
                expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(4096);
                expect(result.items.length).toBeGreaterThan(0);
                items.push(...result.items);
                page = result.next;
            }

            return items;
        };

        const listed = readAll((page) => {
            const {b, next} = library.listLibrary(device, page);

            return {items: b, next};
        });
        expect(listed.map((book) => book.id)).toEqual(books);
        expect(listed[0]).toMatchObject({t: longText, a: longText});

        const chapters = readAll((page) => {
            const {c, next} = library.listChapters(device, big, page)!;

            return {items: c, next};
        });
        expect(chapters.map((chapter) => chapter.i)).toEqual(
            Array.from({length: 60}, (_, index) => index)
        );
        expect(chapters[0]!.t).toBe(longText);
    });

    /** Writes a distinct small file for each of a book's rows, as the worker would. */
    const writeFiles = async (storageRoot: string, jobs: JobRepository, book: string) => {
        const rows = jobs.listWatchChapters(jobs.findByPublicId(book)!.internalId);
        for (const row of rows) {
            const path = join(storageRoot, row.relativePath);
            await mkdir(dirname(path), {recursive: true});
            await writeFile(path, `audio of ${row.chapterId}`);
        }

        return rows;
    };

    it("opens a ready book's file for its device, as often as asked", async () => {
        const {storageRoot, jobs, library, device} = await setUp();
        const book = addBook(jobs, device.id, "ready", {files: 1});
        const [row] = await writeFiles(storageRoot, jobs, book);

        for (let fetch = 0; fetch < 3; fetch += 1) {
            const audio = await library.openChapterAudio(device, row!.chapterId, now);

            expect(audio).toEqual({
                path: join(storageRoot, row!.relativePath),
                size: Buffer.byteLength(`audio of ${row!.chapterId}`)
            });
            expect(await readFile((audio as {path: string}).path, "utf8")).toBe(
                `audio of ${row!.chapterId}`
            );
        }
    });

    it("answers another device's, an unknown, or a no-longer-held file as not found", async () => {
        const {storageRoot, jobs, library, device, other} = await setUp();
        const [mine] = await writeFiles(
            storageRoot,
            jobs,
            addBook(jobs, device.id, "ready", {files: 1})
        );
        const [gone] = await writeFiles(
            storageRoot,
            jobs,
            addBook(jobs, device.id, "expired", {files: 1})
        );

        expect(await library.openChapterAudio(other, mine!.chapterId, now)).toBeNull();
        expect(await library.openChapterAudio(device, "no-such-chapter", now)).toBeNull();
        expect(await library.openChapterAudio(device, gone!.chapterId, now)).toBeNull();
    });

    it("lets one device download a whole 60-chapter book without hitting a rate limit", async () => {
        const {storageRoot, jobs, library, device} = await setUp();
        const rows = await writeFiles(
            storageRoot,
            jobs,
            addBook(jobs, device.id, "ready", {files: 60})
        );

        for (const row of rows) {
            expect(await library.openChapterAudio(device, row.chapterId, now)).toMatchObject({
                size: expect.any(Number)
            });
        }
    });

    it("limits audio per device, not across devices", async () => {
        const {storageRoot, jobs, library, device, other} = await setUp({watchAudioRateLimit: 2});
        const [mine] = await writeFiles(
            storageRoot,
            jobs,
            addBook(jobs, device.id, "ready", {files: 1})
        );
        const [theirs] = await writeFiles(
            storageRoot,
            jobs,
            addBook(jobs, other.id, "ready", {files: 1})
        );

        await library.openChapterAudio(device, mine!.chapterId, now);
        await library.openChapterAudio(device, mine!.chapterId, now);

        expect(await library.openChapterAudio(device, mine!.chapterId, now)).toBe("rate-limited");
        expect(await library.openChapterAudio(other, theirs!.chapterId, now)).toMatchObject({
            size: expect.any(Number)
        });
    });

    it("keeps a partly acknowledged book, and purges it once every file is confirmed", async () => {
        const {storageRoot, jobs, library, device, other} = await setUp();
        const book = addBook(jobs, device.id, "ready", {files: 2});
        const [first, second] = await writeFiles(storageRoot, jobs, book);

        expect(await library.acknowledgeBook(other, book, [first!.chapterId], now)).toBeNull();
        expect(await library.acknowledgeBook(device, book, [first!.chapterId], now)).toEqual({
            s: "ready"
        });
        expect(await library.acknowledgeBook(device, book, [first!.chapterId], now)).toEqual({
            s: "ready"
        });
        expect(await library.openChapterAudio(device, second!.chapterId, now)).not.toBeNull();

        const all = [first!.chapterId, second!.chapterId];
        expect(await library.acknowledgeBook(device, book, all, now)).toEqual({s: "delivered"});
        expect(await library.acknowledgeBook(device, book, all, now)).toEqual({s: "delivered"});
        expect(await library.openChapterAudio(device, second!.chapterId, now)).toBeNull();
        expect(library.listLibrary(device, 0).b).toMatchObject([{id: book, s: "delivered"}]);
    });

    it("removes a book from the library, purging its files if still held, idempotently", async () => {
        const {storageRoot, jobs, library, device, other} = await setUp();
        const held = addBook(jobs, device.id, "ready", {files: 1});
        const [file] = await writeFiles(storageRoot, jobs, held);
        const delivered = addBook(jobs, device.id, "ready", {files: 1});
        const [deliveredFile] = jobs.listWatchChapters(jobs.findByPublicId(delivered)!.internalId);
        await library.acknowledgeBook(device, delivered, [deliveredFile!.chapterId], now);
        const kept = addBook(jobs, device.id, "ready", {files: 1});

        expect(await library.removeBook(other, held, now)).toBeNull();
        for (const book of [held, held, delivered]) {
            expect(await library.removeBook(device, book, now)).toEqual({status: "removed"});
        }

        expect(await library.openChapterAudio(device, file!.chapterId, now)).toBeNull();
        expect(jobs.findByPublicId(held)?.status).toBe("expired");
        expect(library.listLibrary(device, 0).b.map((book) => book.id)).toEqual([kept]);
        // A removed book's chapter titles go with it, delivered or not; the kept book's stay.
        for (const book of [held, delivered]) {
            expect(jobs.listWatchChapters(jobs.findByPublicId(book)!.internalId)).toEqual([]);
            expect(library.listChapters(device, book, 0)).toEqual({c: [], next: null});
        }
        expect(jobs.listWatchChapters(jobs.findByPublicId(kept)!.internalId)).toHaveLength(1);
    });

    it("lists a ready book as expired from the moment its audio stops, before cleanup runs", async () => {
        const {storageRoot, jobs, library, device} = await setUp();
        const book = addBook(jobs, device.id, "ready", {files: 1});
        const [file] = await writeFiles(storageRoot, jobs, book);
        const justBefore = new Date(Date.parse(later) - 1);
        const atExpiry = new Date(later);

        expect(library.listLibrary(device, 0, justBefore).b[0]!.s).toBe("ready");
        expect(await library.openChapterAudio(device, file!.chapterId, justBefore)).not.toBeNull();

        expect(library.listLibrary(device, 0, atExpiry).b[0]!.s).toBe("expired");
        expect(await library.openChapterAudio(device, file!.chapterId, atExpiry)).toBeNull();
        expect(await library.acknowledgeBook(device, book, [], atExpiry)).toEqual({s: "expired"});
    });

    it("takes a queued book out of the queue before deleting its files, so the worker cannot claim it", async () => {
        const {storageRoot, jobs, library, device} = await setUp();
        const book = addBook(jobs, device.id, "queued");
        const {internalId} = jobs.findByPublicId(book)!;
        const directory = join(storageRoot, "jobs", internalId);
        await mkdir(join(directory, "source"), {recursive: true});
        await writeFile(join(directory, "source", "source.m4b"), "upload");
        jobs.createStorageReservationIfCapacity(
            {
                ownerId: internalId,
                reservedBytes: 80,
                createdAt: now.toISOString(),
                expiresAt: later
            },
            100
        );

        const removing = library.removeBook(device, book, now);
        // The worker polls while the API is still deleting the files.
        expect(jobs.claimQueuedJob(now.toISOString())).toBeNull();
        await removing;

        expect(jobs.findByPublicId(book)?.status).toBe("expired");
        expect(jobs.hasActiveStorageReservation(internalId)).toBe(false);
        await expect(access(directory)).rejects.toThrow();
    });

    it("purges a revoked device's pending books and rejects its token", async () => {
        const {storageRoot, database, jobs, library, other} = await setUp();
        const {token} = library.registerDevice(now);
        const device = library.authenticateDevice(token, now)!;
        const ready = addBook(jobs, device.id, "ready", {files: 2});
        const [file] = await writeFiles(storageRoot, jobs, ready);
        await library.acknowledgeBook(device, ready, [file!.chapterId], now);
        const delivered = addBook(jobs, device.id, "ready", {files: 1});
        const [deliveredFile] = jobs.listWatchChapters(jobs.findByPublicId(delivered)!.internalId);
        await library.acknowledgeBook(device, delivered, [deliveredFile!.chapterId], now);
        const theirs = addBook(jobs, other.id, "ready", {files: 1});
        library.issueLinkCode(device, now);
        library.issueLinkCode(other, now);
        // Last: adding a ready book claims the oldest queued one.
        const queued = addBook(jobs, device.id, "queued");

        await library.revokeDevice(device, now);

        expect(library.authenticateDevice(token, now)).toBeNull();
        expect(jobs.findByPublicId(ready)?.status).toBe("expired");
        expect(jobs.findByPublicId(queued)?.status).toBe("expired");
        expect(jobs.findByPublicId(theirs)?.status).toBe("ready");
        expect(await library.openChapterAudio(device, file!.chapterId, now)).toBeNull();
        // Its link codes and chapter titles are gone, delivered books included; the other watch's stay.
        const devicesWith = (table: string) =>
            database.prepare(`SELECT DISTINCT device_id FROM ${table}`).pluck().all();
        expect(devicesWith("watch_link_codes")).toEqual([other.id]);
        expect(devicesWith("watch_chapters")).toEqual([other.id]);
        // The uploader's status page still knows the job was sent to a watch.
        expect(toPublicJobStatus(jobs.findByPublicId(delivered)!).watchBound).toBe(true);
    });

    it("keeps purging a forgotten watch's other books when one purge fails", async () => {
        const {storageRoot, database, jobs, library, device} = await setUp();
        const broken = addBook(jobs, device.id, "ready", {files: 1});
        const fine = addBook(jobs, device.id, "ready", {files: 1});
        await writeFiles(storageRoot, jobs, fine);
        // A path outside the storage root makes the purge of the first book throw.
        database
            .prepare("UPDATE jobs SET output_path = ? WHERE public_job_id = ?")
            .run(join(storageRoot, "..", "outside"), broken);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

        await library.revokeDevice(device, now);

        expect(warn).toHaveBeenCalledTimes(1);
        warn.mockRestore();
        expect(jobs.findByPublicId(broken)?.status).toBe("ready");
        expect(jobs.findByPublicId(fine)?.status).toBe("expired");
        await expect(
            access(join(storageRoot, "jobs", jobs.findByPublicId(fine)!.internalId))
        ).rejects.toThrow();
    });

    it("skips no book when one from an earlier page is removed or a new one added between reads", async () => {
        const {jobs, library, device} = await setUp();
        // About 1 KB per book, so a page holds three.
        const books = Array.from({length: 13}, () =>
            addBook(jobs, device.id, "failed", {title: "📚".repeat(255)})
        );

        const first = library.listLibrary(device, 0, now);
        await library.removeBook(device, first.b[0]!.id, now);
        const added = addBook(jobs, device.id, "failed");
        const listed = first.b.map((book) => book.id);
        let cursor = first.next;
        while (cursor !== null) {
            const page = library.listLibrary(device, cursor, now);
            expect(page.next).not.toBe(cursor);
            listed.push(...page.b.map((book) => book.id));
            cursor = page.next;
        }

        expect(listed).toEqual([...books, added]);
    });

    it("stops serving and counting an acknowledged book whose purge failed, until cleanup purges it", async () => {
        const {storageRoot, database, jobs, library, device} = await setUp({
            watchMaxPendingBooks: 1
        });
        const book = addBook(jobs, device.id, "ready", {files: 1});
        const [file] = await writeFiles(storageRoot, jobs, book);
        const {internalId, outputPath} = jobs.findByPublicId(book)!;
        // Unexpired whatever the clock says, and a path outside the storage root fails the purge.
        const setJob = database.prepare(
            "UPDATE jobs SET expires_at = '2999-01-01T00:00:00.000Z', output_path = ? WHERE internal_id = ?"
        );
        setJob.run(join(storageRoot, "..", "outside"), internalId);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

        expect(await library.acknowledgeBook(device, book, [file!.chapterId], now)).toEqual({
            s: "delivered"
        });
        expect(warn).toHaveBeenCalledTimes(1);
        warn.mockRestore();
        expect(jobs.findByPublicId(book)?.status).toBe("ready");
        expect(await library.openChapterAudio(device, file!.chapterId, now)).toBeNull();
        expect(() =>
            library.checkLinkCode(library.issueLinkCode(device, now).code, now)
        ).not.toThrow();

        setJob.run(outputPath, internalId);
        await runCleanup(makeConfig(storageRoot), jobs);

        expect(jobs.findByPublicId(book)?.status).toBe("expired");
        await expect(access(join(storageRoot, file!.relativePath))).rejects.toThrow();
        expect(library.listLibrary(device, 0, now).b).toMatchObject([{id: book, s: "delivered"}]);
    });

    it("expires a book and drops its chapter titles together, and cleanup drops ones left behind", async () => {
        const {storageRoot, jobs, library, device} = await setUp();
        const interrupted = addBook(jobs, device.id, "ready", {files: 1});
        const leftBehind = addBook(jobs, device.id, "ready", {files: 2});
        const delivered = addBook(jobs, device.id, "ready", {files: 1});
        const [deliveredFile] = jobs.listWatchChapters(jobs.findByPublicId(delivered)!.internalId);
        await library.acknowledgeBook(device, delivered, [deliveredFile!.chapterId], now);

        // A crash between expiring the job and dropping its rows rolls both back.
        const crash = vi
            .spyOn(jobs, "deleteUndeliveredWatchChapters")
            .mockImplementationOnce(() => {
                throw new Error("crash");
            });
        await expect(
            purgeJob(storageRoot, jobs, jobs.findByPublicId(interrupted)!, now.toISOString())
        ).rejects.toThrow("crash");
        crash.mockRestore();
        expect(jobs.findByPublicId(interrupted)?.status).toBe("ready");
        expect(library.listChapters(device, interrupted, 0)!.c).toHaveLength(1);

        // The state such a crash left before the two steps shared a transaction.
        jobs.markExpired(jobs.findByPublicId(leftBehind)!.internalId, now.toISOString());
        await runCleanup(makeConfig(storageRoot), jobs);

        expect(library.listChapters(device, leftBehind, 0)).toEqual({c: [], next: null});
        expect(library.listChapters(device, delivered, 0)!.c).toHaveLength(1);
    });

    it("acknowledges a 1,001-file book in batches of 100, purging it with the last batch", async () => {
        const {jobs, library, device} = await setUp();
        const book = addBook(jobs, device.id, "ready", {files: 1_001});
        const {internalId} = jobs.findByPublicId(book)!;
        const ids = jobs.listWatchChapters(internalId).map((row) => row.chapterId);

        for (let start = 0; start < ids.length; start += 100) {
            const result = await library.acknowledgeBook(
                device,
                book,
                ids.slice(start, start + 100),
                now
            );
            expect(result).toEqual({s: start + 100 < ids.length ? "ready" : "delivered"});
        }

        expect(jobs.findByPublicId(book)?.status).toBe("expired");
        expect(jobs.listWatchChapters(internalId)).toHaveLength(1_001);
    });
});
