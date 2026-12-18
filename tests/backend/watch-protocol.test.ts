import {access, copyFile, mkdir, readFile, stat} from "node:fs/promises";
import {join} from "node:path";
import {describe, expect, it, vi} from "vitest";
import {createJobRepository, openDatabase} from "../../server/utils/backend/database";
import {hashBrowserJobAccessToken} from "../../server/utils/backend/ids";
import {createWatchLibrary} from "../../server/utils/backend/watch-library";
import {processJob} from "../../server/utils/backend/worker";
import {
    createSyntheticAudiobook,
    makeConfig,
    makeStorageRoot,
    probeMedia,
    registerBackendTestHooks
} from "./helpers";

vi.mock("mailgun.js", async () => (await import("./mailgun-mock")).mailgunModuleMock());

registerBackendTestHooks();

/** Pages through a paginated watch endpoint, returning every item. */
const readAllPages = <T>(read: (page: number) => {items: T[]; next: number | null}) => {
    const items: T[] = [];
    let page: number | null = 0;
    while (page !== null) {
        const result = read(page);
        items.push(...result.items);
        page = result.next;
    }

    return items;
};

describe("watch protocol", () => {
    it("register, link, upload, process, page the library and chapters, fetch MP3 audio, then acknowledge", async () => {
        const storageRoot = await makeStorageRoot();
        // The synthetic book has two 2-second chapters; a 1.5-second cap cuts each into two parts.
        const config = {...makeConfig(storageRoot), watchMaxPartSeconds: 1.5};
        const database = openDatabase(storageRoot);
        const jobs = createJobRepository(database);
        const watch = createWatchLibrary(database, config);

        // The watch registers and shows a code; the upload form claims it.
        const {token} = watch.registerDevice();
        const device = watch.authenticateDevice(token)!;
        const {code} = watch.issueLinkCode(device);
        const sourceDirectory = join(storageRoot, "jobs", "protocol-job", "source");
        await mkdir(sourceDirectory, {recursive: true});
        const sourcePath = join(sourceDirectory, "source.m4b");
        await copyFile(await createSyntheticAudiobook(storageRoot, "m4b"), sourcePath);
        jobs.createStorageReservationIfCapacity(
            {
                ownerId: "protocol-job",
                reservedBytes: 1,
                createdAt: new Date().toISOString(),
                expiresAt: new Date(Date.now() + 60_000).toISOString()
            },
            Number.MAX_SAFE_INTEGER
        );
        jobs.createJob({
            publicJobId: "protocol-public-id",
            internalId: "protocol-job",
            kind: "split",
            displayFilename: "Book.m4b",
            sourceFormat: "m4b",
            outputFormat: "m4b",
            fileSize: (await stat(sourcePath)).size,
            email: "reader@example.test",
            sourcePath,
            createdAt: new Date().toISOString(),
            browserJobAccessTokenHash: hashBrowserJobAccessToken("browser-token"),
            splitWithoutChapters: false,
            watchDeviceId: watch.claimLinkCodeForUpload(code).id
        });

        expect(watch.listLibrary(device, 0).b).toEqual([
            {id: "protocol-public-id", t: "Book", a: null, s: "preparing", n: 0}
        ]);

        await processJob(config, jobs, jobs.claimQueuedJob(new Date().toISOString())!);

        // The files are on disk now, so the upload-time reservation is not held for the 7 days.
        expect(jobs.hasActiveStorageReservation("protocol-job")).toBe(false);

        const books = readAllPages((page) => {
            const {b, next} = watch.listLibrary(device, page);

            return {items: b, next};
        });
        expect(books).toEqual([
            {
                id: "protocol-public-id",
                t: "Synthetic Book",
                a: "Synthetic Author",
                s: "ready",
                n: 4
            }
        ]);

        const chapters = readAllPages((page) => {
            const {c, next} = watch.listChapters(device, books[0]!.id, page)!;

            return {items: c, next};
        });
        expect(chapters.map(({i, p, t}) => [i, p, t])).toEqual([
            [0, 0, "Intro/One (part 1)"],
            [0, 1, "Intro/One (part 2)"],
            [1, 0, "Second: Part (part 1)"],
            [1, 1, "Second: Part (part 2)"]
        ]);

        for (const [index, chapter] of chapters.entries()) {
            const audio = await watch.openChapterAudio(device, chapter.id);
            if (!audio || audio === "rate-limited") {
                throw new Error(`chapter ${chapter.id} was not served`);
            }
            const bytes = await readFile(audio.path);
            const probed = await probeMedia(audio.path);

            expect(audio.size).toBe(chapter.b);
            expect(bytes.length).toBe(chapter.b);
            expect(probed.streams.map((stream) => stream.codec_name)).toEqual(["mp3"]);
            expect(probed.format.tags?.title).toBe(chapter.t);
            expect(probed.format.tags?.album).toBe("Synthetic Book");
            expect(probed.format.tags?.artist).toBe("Synthetic Author");
            expect(probed.format.tags?.track).toBe(`${index + 1}/4`);
        }

        // The watch has every file: Chaptify drops its copy, the library keeps the book.
        expect(
            await watch.acknowledgeBook(
                device,
                books[0]!.id,
                chapters.map((chapter) => chapter.id)
            )
        ).toEqual({s: "delivered"});
        await expect(access(join(storageRoot, "jobs", "protocol-job"))).rejects.toThrow();
        expect(jobs.hasActiveStorageReservation("protocol-job")).toBe(false);
        expect(watch.listLibrary(device, 0).b).toEqual([{...books[0], s: "delivered"}]);
        expect(await watch.openChapterAudio(device, chapters[0]!.id)).toBeNull();
    });
});
