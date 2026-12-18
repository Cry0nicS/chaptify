import type {BackendConfig} from "../../server/utils/backend/config";
import {access, copyFile, mkdir, readdir, stat, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {afterEach, describe, expect, it, vi} from "vitest";
import {runCleanup} from "../../server/utils/backend/cleanup";
import {createJobRepository, openDatabase} from "../../server/utils/backend/database";
import {hashBrowserJobAccessToken} from "../../server/utils/backend/ids";
import {createWatchLibrary} from "../../server/utils/backend/watch-library";
import {processJob, recoverInterruptedJobs} from "../../server/utils/backend/worker";
import {
    createChapterlessAudio,
    createSyntheticAudiobook,
    makeConfig,
    makeStorageRoot,
    probeMedia,
    registerBackendTestHooks
} from "./helpers";
import {getMailgunCreateMock} from "./mailgun-mock";

vi.mock("mailgun.js", async () => (await import("./mailgun-mock")).mailgunModuleMock());

registerBackendTestHooks();
afterEach(() => {
    vi.useRealTimers();
});

const HOUR_MS = 60 * 60 * 1000;

const INTERNAL_ID = "watch-job";

type SourceFormat = "mp3" | "m4b";

/** A claimed, watch-bound split job whose upload asked for m4b output. */
const claimWatchJob = async (
    storageRoot: string,
    sourcePath: string,
    sourceFormat: SourceFormat = "m4b",
    splitWithoutChapters = false
) => {
    const database = openDatabase(storageRoot);
    const jobs = createJobRepository(database);
    const library = createWatchLibrary(database, makeConfig(storageRoot));
    const device = library.authenticateDevice(library.registerDevice().token)!;
    jobs.createJob({
        publicJobId: "watch-public-id",
        internalId: INTERNAL_ID,
        kind: "split",
        displayFilename: `Book.${sourceFormat}`,
        sourceFormat,
        outputFormat: "m4b",
        fileSize: (await stat(sourcePath)).size,
        email: "reader@example.test",
        sourcePath,
        createdAt: new Date().toISOString(),
        browserJobAccessTokenHash: hashBrowserJobAccessToken("browser-token"),
        splitWithoutChapters,
        watchDeviceId: device.id
    });

    return {jobs, library, device, claimed: jobs.claimQueuedJob(new Date().toISOString())!};
};

/** Puts a generated source where an upload would: by default the two-chapter synthetic book. */
const stageSource = async (
    storageRoot: string,
    sourceFormat: SourceFormat = "m4b",
    generate: typeof createSyntheticAudiobook = createSyntheticAudiobook
) => {
    const generated = await generate(storageRoot, sourceFormat);
    const sourceDirectory = join(storageRoot, "jobs", INTERNAL_ID, "source");
    await mkdir(sourceDirectory, {recursive: true});
    const sourcePath = join(sourceDirectory, `source.${sourceFormat}`);
    await copyFile(generated, sourcePath);

    return sourcePath;
};

const processWatchJob = async (overrides: Partial<BackendConfig> = {}) => {
    const storageRoot = await makeStorageRoot();
    const sourcePath = await stageSource(storageRoot);
    const {jobs, claimed} = await claimWatchJob(storageRoot, sourcePath);
    // The synthetic book has two 2-second chapters; a 1.5-second cap cuts each into two parts.
    const config = {...makeConfig(storageRoot), watchMaxPartSeconds: 1.5, ...overrides};

    await processJob(config, jobs, claimed);

    return {storageRoot, sourcePath, jobs, config};
};

describe("watch-bound processing", () => {
    it("keeps capped, tagged MP3 parts instead of a ZIP, even when m4b was asked for", async () => {
        const {storageRoot, sourcePath, jobs} = await processWatchJob();

        const job = jobs.findByInternalId(INTERNAL_ID);
        expect(job?.status).toBe("ready");
        const rows = jobs.listWatchChapters(INTERNAL_ID);

        expect(
            rows.map(({chapterIndex, partIndex, title}) => [chapterIndex, partIndex, title])
        ).toEqual([
            // The titles as embedded in the book, punctuation included: not the file-name form.
            [0, 0, "Intro/One (part 1)"],
            [0, 1, "Intro/One (part 2)"],
            [1, 0, "Second: Part (part 1)"],
            [1, 1, "Second: Part (part 2)"]
        ]);

        const keptFiles: string[] = [];
        for (const [index, row] of rows.entries()) {
            const path = join(storageRoot, row.relativePath);
            keptFiles.push(path);
            const probed = await probeMedia(path);
            const tags = probed.format.tags || {};

            expect(row.chapterId).toMatch(/^[\w-]{16,}$/);
            expect(row.sizeBytes).toBe((await stat(path)).size);
            expect(row.durationSeconds).toBeCloseTo(1, 1);
            expect(Math.abs(Number(probed.format.duration) - 1)).toBeLessThan(0.3);
            expect(probed.streams.map((stream) => stream.codec_name)).toEqual(["mp3"]);
            expect(tags.title).toBe(row.title);
            expect(tags.album).toBe("Synthetic Book");
            expect(tags.artist).toBe("Synthetic Author");
            expect(tags.track).toBe(`${index + 1}/4`);
        }

        expect(new Set(rows.map((row) => row.chapterId)).size).toBe(4);
        const jobDirectory = join(storageRoot, "jobs", INTERNAL_ID);
        const onDisk = await readdir(jobDirectory, {recursive: true});
        expect(onDisk.filter((entry) => entry.endsWith(".zip"))).toEqual([]);
        expect(onDisk.filter((entry) => entry.endsWith(".mp3")).sort()).toEqual(
            keptFiles.map((path) => path.slice(jobDirectory.length + 1)).sort()
        );
        await expect(access(sourcePath)).rejects.toThrow();
    });

    it("stream-copies an MP3 source into tagged parts instead of re-encoding it", async () => {
        const storageRoot = await makeStorageRoot();
        const sourcePath = await stageSource(storageRoot, "mp3");
        const {jobs, claimed} = await claimWatchJob(storageRoot, sourcePath, "mp3");

        await processJob({...makeConfig(storageRoot), watchMaxPartSeconds: 1.5}, jobs, claimed);

        expect(jobs.findByInternalId(INTERNAL_ID)?.status).toBe("ready");
        const rows = jobs.listWatchChapters(INTERNAL_ID);
        expect(rows).toHaveLength(4);
        for (const [index, row] of rows.entries()) {
            const probed = await probeMedia(join(storageRoot, row.relativePath));
            const format = probed.format as typeof probed.format & {bit_rate?: string};

            expect(probed.streams.map((stream) => stream.codec_name)).toEqual(["mp3"]);
            // The synthetic source is 64 kbit/s; a re-encode would come out at 128 kbit/s.
            expect(Number(format.bit_rate)).toBeLessThan(100_000);
            expect(format.tags).toMatchObject({
                title: `${index < 2 ? "Intro/One" : "Second: Part"} (part ${(index % 2) + 1})`,
                album: "Synthetic Book",
                artist: "Synthetic Author",
                track: `${index + 1}/4`
            });
        }
    });

    it("sends a chapterless book as fixed-length MP3 parts when the upload asked for that", async () => {
        const storageRoot = await makeStorageRoot();
        const sourcePath = await stageSource(storageRoot, "m4b", (root, format) =>
            createChapterlessAudio(root, format, 5)
        );
        const {jobs, claimed} = await claimWatchJob(storageRoot, sourcePath, "m4b", true);
        // 5 s of audio in 2 s segments: the last second folds into the second part.
        const config = {
            ...makeConfig(storageRoot),
            fallbackSegmentSeconds: 2,
            minSegmentedDurationSeconds: 4
        };

        await processJob(config, jobs, claimed);

        expect(jobs.findByInternalId(INTERNAL_ID)?.status).toBe("ready");
        const rows = jobs.listWatchChapters(INTERNAL_ID);
        expect(
            rows.map(({chapterIndex, partIndex, title}) => [chapterIndex, partIndex, title])
        ).toEqual([
            [0, 0, "Part 1"],
            [1, 0, "Part 2"]
        ]);
        for (const row of rows) {
            const probed = await probeMedia(join(storageRoot, row.relativePath));

            expect(probed.streams.map((stream) => stream.codec_name)).toEqual(["mp3"]);
            expect(probed.format.tags?.title).toBe(row.title);
        }
        const onDisk = await readdir(join(storageRoot, "jobs", INTERNAL_ID), {recursive: true});
        expect(onDisk.filter((entry) => entry.endsWith(".zip"))).toEqual([]);
        expect(onDisk.filter((entry) => entry.endsWith(".mp3"))).toHaveLength(2);
    });

    it("counts chapters, not the parts long chapters are cut into, against the chapter limit", async () => {
        const {jobs} = await processWatchJob({maxChapters: 2});

        expect(jobs.findByInternalId(INTERNAL_ID)?.status).toBe("ready");
        expect(jobs.listWatchChapters(INTERNAL_ID)).toHaveLength(4);
    });

    it.each([
        ["removed from the watch", "remove"],
        ["on a watch that was forgotten", "revoke"]
    ] as const)("purges a book %s while processing, without emailing", async (_label, action) => {
        const storageRoot = await makeStorageRoot();
        const sourcePath = await stageSource(storageRoot);
        const {jobs, library, device, claimed} = await claimWatchJob(storageRoot, sourcePath);

        await processJob(makeConfig(storageRoot), jobs, claimed, {
            beforeMarkReady: async () => {
                await (action === "remove"
                    ? library.removeBook(device, claimed.publicJobId)
                    : library.revokeDevice(device));
            }
        });

        expect(jobs.findByInternalId(INTERNAL_ID)?.status).toBe("expired");
        expect(await getMailgunCreateMock()).not.toHaveBeenCalled();
        await expect(access(join(storageRoot, "jobs", INTERNAL_ID))).rejects.toThrow();
    });

    it("keeps a ready watch book past the 12-hour window and expires it after the watch window", async () => {
        const {storageRoot, jobs, config} = await processWatchJob();
        const [firstFile] = jobs.listWatchChapters(INTERNAL_ID);
        const filePath = join(storageRoot, firstFile!.relativePath);
        jobs.createJob({
            publicJobId: "zip-public-id",
            internalId: "zip-job",
            kind: "split",
            displayFilename: "Other.m4b",
            sourceFormat: "m4b",
            outputFormat: "m4b",
            fileSize: 100,
            email: "other@example.test",
            sourcePath: join(storageRoot, "jobs", "zip-job", "source", "source.m4b"),
            createdAt: new Date().toISOString(),
            browserJobAccessTokenHash: hashBrowserJobAccessToken("other-token"),
            splitWithoutChapters: false
        });
        jobs.claimQueuedJob(new Date().toISOString());
        jobs.markReady(
            "zip-job",
            join(storageRoot, "jobs", "zip-job", "output", "Other.zip"),
            null,
            new Date().toISOString(),
            new Date(Date.now() + 12 * HOUR_MS).toISOString()
        );
        const start = Date.now();
        vi.useFakeTimers({toFake: ["Date"]});

        vi.setSystemTime(start + 13 * HOUR_MS);
        await runCleanup(config, jobs);

        expect(jobs.findByInternalId("zip-job")?.status).toBe("expired");
        expect(jobs.findByInternalId(INTERNAL_ID)?.status).toBe("ready");
        await expect(access(filePath)).resolves.toBeUndefined();

        vi.setSystemTime(start + 169 * HOUR_MS);
        await runCleanup(config, jobs);

        expect(jobs.findByInternalId(INTERNAL_ID)?.status).toBe("expired");
        await expect(access(filePath)).rejects.toThrow();
    });

    it("emails a watch variant with no download link", async () => {
        const {jobs} = await processWatchJob();
        const create = await getMailgunCreateMock();

        expect(create).toHaveBeenCalledTimes(1);
        const message = create.mock.calls[0]![1] as {subject: string; text: string; html: string};
        expect(message.subject).toBe("Your Chaptify audiobook is ready");
        // Nothing proves a watch starts a sync by itself, so the email says how to start one.
        for (const body of [message.text, message.html]) {
            expect(body).toContain("open Chaptify on your watch and choose");
            expect(body).toContain("Sync now");
            expect(body).toContain("The watch must be on Wi-Fi");
            expect(body).not.toMatch(/https?:|\/api\/download|href/);
        }
        expect(jobs.findByInternalId(INTERNAL_ID)?.emailStatus).toBe("sent");
    });

    it("recovery removes the partial file rows of an interrupted job along with its files", async () => {
        const storageRoot = await makeStorageRoot();
        const sourcePath = await stageSource(storageRoot);
        const {jobs, claimed} = await claimWatchJob(storageRoot, sourcePath);
        const partialPath = join(storageRoot, "jobs", INTERNAL_ID, "output", "01 - Intro.mp3");
        await mkdir(join(storageRoot, "jobs", INTERNAL_ID, "output"), {recursive: true});
        await writeFile(partialPath, "partial");
        jobs.recordWatchChapters(INTERNAL_ID, claimed.watchDeviceId!, [
            {
                chapterIndex: 0,
                partIndex: 0,
                title: "Intro",
                durationSeconds: 2,
                sizeBytes: 7,
                relativePath: join("jobs", INTERNAL_ID, "output", "01 - Intro.mp3")
            }
        ]);

        await recoverInterruptedJobs(makeConfig(storageRoot), jobs);

        expect(jobs.findByInternalId(INTERNAL_ID)?.status).toBe("queued");
        expect(jobs.listWatchChapters(INTERNAL_ID)).toEqual([]);
        await expect(access(partialPath)).rejects.toThrow();
        await expect(access(sourcePath)).resolves.toBeUndefined();
    });
});
