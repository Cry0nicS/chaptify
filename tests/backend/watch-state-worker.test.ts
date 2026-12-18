import type {ProcessJobDependencies} from "../../server/utils/backend/worker";
import {access, mkdir, writeFile} from "node:fs/promises";
import {dirname, join} from "node:path";
import {describe, expect, it, vi} from "vitest";
import {purgeJob} from "../../server/utils/backend/cleanup";
import {hashBrowserJobAccessToken} from "../../server/utils/backend/ids";
import {createWatchLibrary} from "../../server/utils/backend/watch-library";
import {processJob, recoverInterruptedJobs} from "../../server/utils/backend/worker";
import {createRepository, makeConfig, registerBackendTestHooks} from "./helpers";

vi.mock("mailgun.js", async () => (await import("./mailgun-mock")).mailgunModuleMock());

registerBackendTestHooks();

const INTERNAL_ID = "watch-job";
const PUBLIC_ID = "watch-public-id";

/** A claimed watch-bound job with its upload on disk and its storage reservation held. */
const claimWatchJob = async () => {
    const {storageRoot, database, jobs} = await createRepository();
    const config = makeConfig(storageRoot);
    const library = createWatchLibrary(database, config);
    const device = library.authenticateDevice(library.registerDevice().token)!;
    const directory = join(storageRoot, "jobs", INTERNAL_ID);
    const sourcePath = join(directory, "source", "source.m4b");
    await mkdir(dirname(sourcePath), {recursive: true});
    await writeFile(sourcePath, "source");
    jobs.createStorageReservationIfCapacity(
        {
            ownerId: INTERNAL_ID,
            reservedBytes: 80,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 60_000).toISOString()
        },
        100
    );
    jobs.createJob({
        publicJobId: PUBLIC_ID,
        internalId: INTERNAL_ID,
        kind: "split",
        displayFilename: "Book.m4b",
        sourceFormat: "m4b",
        outputFormat: "m4b",
        fileSize: 6,
        email: "reader@example.test",
        sourcePath,
        createdAt: new Date().toISOString(),
        browserJobAccessTokenHash: hashBrowserJobAccessToken("browser-token"),
        splitWithoutChapters: false,
        watchDeviceId: device.id
    });
    const claimed = jobs.claimQueuedJob(new Date().toISOString())!;

    return {storageRoot, config, jobs, library, device, directory, sourcePath, claimed};
};

/** Stands in for FFmpeg: a two-chapter book whose files are written where the worker asks. */
const media = () =>
    ({
        inspectAudioFile: async () => ({
            duration: 4,
            audioCodec: "aac",
            chapters: [
                {title: "Intro", start: 0, end: 2},
                {title: "Second", start: 2, end: 4}
            ],
            bookTitle: null,
            author: null,
            segmented: false
        }),
        splitChapters: async (_root, _source, directory, plan) => {
            const paths = plan.chapters.map((chapter, index) =>
                join(directory, `0${index + 1} - ${chapter.title}.mp3`)
            );
            for (const path of paths) {
                await writeFile(path, "audio");
            }

            return paths;
        },
        deliverReadyEmail: vi.fn(async () => {})
    }) satisfies ProcessJobDependencies;

describe("watch-bound job state in the worker", () => {
    it("gives up its storage reservation once ready, and the later purge stays harmless", async () => {
        const {storageRoot, config, jobs, claimed} = await claimWatchJob();

        await processJob(config, jobs, claimed, media());

        const ready = jobs.findByInternalId(INTERNAL_ID)!;
        expect(ready.status).toBe("ready");
        expect(jobs.listWatchChapters(INTERNAL_ID)).toHaveLength(2);
        expect(jobs.hasActiveStorageReservation(INTERNAL_ID)).toBe(false);

        await expect(purgeJob(storageRoot, jobs, ready, new Date().toISOString())).resolves.toBe(
            true
        );
        expect(jobs.hasActiveStorageReservation(INTERNAL_ID)).toBe(false);
    });

    it("leaves no partial files or file rows behind a failed job", async () => {
        const {config, jobs, library, device, directory, claimed} = await claimWatchJob();

        await processJob(config, jobs, claimed, {
            ...media(),
            // Fails after the files are written and their rows recorded.
            beforeMarkReady: () => {
                throw new Error("disk full");
            }
        });

        expect(jobs.findByInternalId(INTERNAL_ID)).toMatchObject({
            status: "failed",
            publicErrorCode: "PROCESSING_FAILED"
        });
        expect(jobs.listWatchChapters(INTERNAL_ID)).toEqual([]);
        await expect(access(join(directory, "output"))).rejects.toThrow();
        expect(jobs.hasActiveStorageReservation(INTERNAL_ID)).toBe(false);
        expect(library.listLibrary(device, 0).b).toMatchObject([
            {id: PUBLIC_ID, s: "failed", n: 0}
        ]);
    });

    it("leaves no partial files or rows behind a job stopped by shutdown, and requeues it", async () => {
        const {config, jobs, directory, sourcePath, claimed} = await claimWatchJob();
        const shutdown = new AbortController();

        await processJob(config, jobs, claimed, {
            ...media(),
            signal: shutdown.signal,
            beforeMarkReady: () => {
                shutdown.abort();
                throw new Error("aborted");
            }
        });

        expect(jobs.findByInternalId(INTERNAL_ID)?.status).toBe("processing");
        expect(jobs.listWatchChapters(INTERNAL_ID)).toEqual([]);
        await expect(access(join(directory, "output"))).rejects.toThrow();

        await recoverInterruptedJobs(config, jobs);

        expect(jobs.findByInternalId(INTERNAL_ID)?.status).toBe("queued");
        expect(jobs.hasActiveStorageReservation(INTERNAL_ID)).toBe(true);
        await expect(access(sourcePath)).resolves.toBeUndefined();
    });

    it("purges a book removed while processing, with its chapter titles, when processing ends", async () => {
        const {config, jobs, library, device, directory, claimed} = await claimWatchJob();
        const dependencies = media();

        await processJob(config, jobs, claimed, {
            ...dependencies,
            beforeMarkReady: async () => {
                await library.removeBook(device, PUBLIC_ID);
            }
        });

        expect(jobs.findByInternalId(INTERNAL_ID)?.status).toBe("expired");
        expect(jobs.listWatchChapters(INTERNAL_ID)).toEqual([]);
        expect(jobs.hasActiveStorageReservation(INTERNAL_ID)).toBe(false);
        expect(dependencies.deliverReadyEmail).not.toHaveBeenCalled();
        await expect(access(directory)).rejects.toThrow();
    });

    it("purges a book removed while processing even when the worker crashed in between", async () => {
        const {config, jobs, library, device, directory, claimed} = await claimWatchJob();
        // The crashed run got as far as one file and its row.
        const partialPath = join("jobs", INTERNAL_ID, "output", "01 - Intro.mp3");
        await mkdir(join(directory, "output"), {recursive: true});
        await writeFile(join(config.storageRoot, partialPath), "partial");
        jobs.recordWatchChapters(INTERNAL_ID, device.id, [
            {
                chapterIndex: 0,
                partIndex: 0,
                title: "Intro",
                durationSeconds: 2,
                sizeBytes: 7,
                relativePath: partialPath
            }
        ]);
        await library.removeBook(device, PUBLIC_ID);
        expect(jobs.findByInternalId(INTERNAL_ID)?.status).toBe("processing");
        expect(claimed.status).toBe("processing");

        await recoverInterruptedJobs(config, jobs);

        expect(jobs.listWatchChapters(INTERNAL_ID)).toEqual([]);
        await expect(access(join(config.storageRoot, partialPath))).rejects.toThrow();
        const dependencies = media();
        await processJob(
            config,
            jobs,
            jobs.claimQueuedJob(new Date().toISOString())!,
            dependencies
        );

        expect(jobs.findByInternalId(INTERNAL_ID)?.status).toBe("expired");
        expect(jobs.listWatchChapters(INTERNAL_ID)).toEqual([]);
        expect(jobs.hasActiveStorageReservation(INTERNAL_ID)).toBe(false);
        expect(dependencies.deliverReadyEmail).not.toHaveBeenCalled();
        expect(library.listLibrary(device, 0).b).toEqual([]);
        await expect(access(directory)).rejects.toThrow();
    });
});
