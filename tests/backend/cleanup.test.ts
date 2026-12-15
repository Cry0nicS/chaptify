import {spawn} from "node:child_process";
import {access, mkdir, stat, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {describe, expect, it, vi} from "vitest";
import {createChapterZip} from "../../server/utils/backend/archive";
import {purgeJob, runCleanup} from "../../server/utils/backend/cleanup";

import {ensurePathInside, safeRemoveInside} from "../../server/utils/backend/paths";
import {createWatchLibrary} from "../../server/utils/backend/watch-library";

import {
    createQueuedJob,
    createRepository,
    makeConfig,
    makeStorageRoot,
    registerBackendTestHooks
} from "./helpers";

vi.mock("mailgun.js", async () => (await import("./mailgun-mock")).mailgunModuleMock());

registerBackendTestHooks();

describe("cleanup and archive safety", () => {
    it("prevents cleanup paths from escaping the storage root", async () => {
        const root = await makeStorageRoot();

        expect(() => ensurePathInside(root, join(root, "jobs", "safe"))).not.toThrow();
        expect(() => ensurePathInside(root, join(root, "..", "outside"))).toThrow();
        await expect(safeRemoveInside(root, join(root, "missing"))).resolves.toBeUndefined();
    });

    it("creates a non-empty ZIP without reading it into memory", async () => {
        const root = await makeStorageRoot();
        const chapters = join(root, "jobs", "job", "chapters");
        const output = join(root, "jobs", "job", "output");
        await mkdir(chapters, {recursive: true});
        await mkdir(output, {recursive: true});
        const chapterPath = join(chapters, "01 - Intro.mp3");
        await writeFile(chapterPath, "synthetic audio bytes");

        const zipPath = await createChapterZip(root, output, "book.zip", [chapterPath]);
        const zipStats = await stat(zipPath);

        expect(zipStats.size).toBeGreaterThan(0);
    });

    it("anonymizes failed jobs and removes orphan directories during cleanup", async () => {
        const {storageRoot, jobs} = await createRepository();
        createQueuedJob(jobs, storageRoot);
        jobs.claimQueuedJob(new Date().toISOString());
        jobs.markFailed(
            "internal-job-id",
            "PROCESSING_FAILED",
            "private diagnostic",
            new Date().toISOString()
        );
        const orphanDirectory = join(storageRoot, "jobs", "orphan-job");
        await mkdir(orphanDirectory, {recursive: true});
        await writeFile(join(orphanDirectory, "file.txt"), "orphan");

        await runCleanup({...makeConfig(storageRoot), orphanJobDirectoryMinAgeMinutes: 0}, jobs);

        const failed = jobs.findByInternalId("internal-job-id");
        expect(failed?.email).toBeNull();
        expect(failed?.displayFilename).toBe("audiobook");
        await expect(access(orphanDirectory)).rejects.toThrow();
    });

    it("does not delete an upload-promoted job directory while its reservation is active", async () => {
        const {storageRoot, jobs} = await createRepository();
        const reservedDirectory = join(storageRoot, "jobs", "reserved-internal-id");
        await mkdir(reservedDirectory, {recursive: true});
        await writeFile(join(reservedDirectory, "file.txt"), "upload");
        jobs.createStorageReservationIfCapacity(
            {
                ownerId: "reserved-internal-id",
                reservedBytes: 80,
                createdAt: "2026-07-11T12:00:00.000Z",
                expiresAt: new Date(Date.now() + 60_000).toISOString()
            },
            100
        );

        await runCleanup({...makeConfig(storageRoot), orphanJobDirectoryMinAgeMinutes: 0}, jobs);

        await expect(access(reservedDirectory)).resolves.toBeUndefined();
    });

    it("purges a ready job once and treats a repeat purge as a no-op", async () => {
        const {storageRoot, jobs} = await createRepository();
        createQueuedJob(jobs, storageRoot);
        jobs.createStorageReservationIfCapacity(
            {
                ownerId: "internal-job-id",
                reservedBytes: 80,
                createdAt: new Date().toISOString(),
                expiresAt: new Date(Date.now() + 60_000).toISOString()
            },
            100
        );
        jobs.claimQueuedJob(new Date().toISOString());
        const outputPath = join(storageRoot, "jobs", "internal-job-id", "output", "book.zip");
        await mkdir(join(storageRoot, "jobs", "internal-job-id", "output"), {recursive: true});
        await writeFile(outputPath, "zip");
        jobs.markReady(
            "internal-job-id",
            outputPath,
            null,
            new Date().toISOString(),
            new Date(Date.now() + 3_600_000).toISOString()
        );
        const job = jobs.findByInternalId("internal-job-id");
        if (!job) {
            throw new Error("Expected ready job");
        }

        await expect(purgeJob(storageRoot, jobs, job, new Date().toISOString())).resolves.toBe(
            true
        );
        await expect(purgeJob(storageRoot, jobs, job, new Date().toISOString())).resolves.toBe(
            false
        );

        expect(jobs.findByInternalId("internal-job-id")?.status).toBe("expired");
        expect(jobs.hasActiveStorageReservation("internal-job-id")).toBe(false);
        await expect(access(join(storageRoot, "jobs", "internal-job-id"))).rejects.toThrow();
    });

    it("cleanup daemon exits promptly from an idle long interval after SIGTERM", async () => {
        const storageRoot = await makeStorageRoot();
        const tsxCli = join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
        const child = spawn(process.execPath, [tsxCli, "server/cleanup.ts"], {
            cwd: process.cwd(),
            env: {
                ...process.env,
                NUXT_STORAGE_ROOT: storageRoot,
                NUXT_CLEANUP_INTERVAL_SECONDS: "3600"
            },
            stdio: "ignore",
            windowsHide: true
        });
        const heartbeatPath = join(storageRoot, "cleanup-heartbeat.json");

        for (let attempt = 0; attempt < 50; attempt += 1) {
            try {
                await access(heartbeatPath);
                break;
            } catch {
                await new Promise((resolve) => setTimeout(resolve, 100));
            }
        }
        await expect(access(heartbeatPath)).resolves.toBeUndefined();

        const exited = new Promise<number | null>((resolve) => {
            child.once("exit", (code) => resolve(code));
        });
        const startedAt = Date.now();
        child.kill("SIGTERM");
        const code = await Promise.race([
            exited,
            new Promise<"timeout">((resolve) => setTimeout(resolve, 4000, "timeout"))
        ]);

        if (code === "timeout") {
            child.kill("SIGKILL");
        }

        expect(code).not.toBe("timeout");
        expect(Date.now() - startedAt).toBeLessThan(4000);
    }, 10_000);
});

describe("cleanup and the watch library", () => {
    const hourAgo = () => new Date(Date.now() - 60 * 60 * 1000);

    const setUp = async () => {
        const {storageRoot, database, jobs} = await createRepository();
        const config = makeConfig(storageRoot);
        const watch = createWatchLibrary(database, config);
        const device = watch.authenticateDevice(watch.registerDevice().token)!;

        return {storageRoot, database, jobs, config, watch, device};
    };

    /** A ready watch book with one file on disk, expiring at `expiresAt`. */
    const addReadyBook = async (
        {storageRoot, jobs}: {storageRoot: string; jobs: Awaited<ReturnType<typeof setUp>>["jobs"]},
        deviceId: number,
        internalId: string,
        expiresAt: string
    ) => {
        const now = new Date().toISOString();
        jobs.createJob({
            publicJobId: `${internalId}-public`,
            internalId,
            kind: "split",
            displayFilename: "Book.m4b",
            sourceFormat: "m4b",
            outputFormat: "m4b",
            fileSize: 100,
            email: null,
            sourcePath: join(storageRoot, "jobs", internalId, "source", "source.m4b"),
            createdAt: now,
            browserJobAccessTokenHash: null,
            splitWithoutChapters: false,
            watchDeviceId: deviceId
        });
        jobs.claimQueuedJob(now);
        const relativePath = `jobs/${internalId}/output/0.mp3`;
        await mkdir(join(storageRoot, "jobs", internalId, "output"), {recursive: true});
        await writeFile(join(storageRoot, relativePath), "audio");
        jobs.recordWatchChapters(internalId, deviceId, [
            {
                chapterIndex: 0,
                partIndex: 0,
                title: "Chapter",
                durationSeconds: 1,
                sizeBytes: 5,
                relativePath
            }
        ]);
        jobs.markReady(
            internalId,
            join(storageRoot, "jobs", internalId, "output"),
            null,
            now,
            expiresAt
        );

        return `${internalId}-public`;
    };

    it("removes expired, unused link codes and keeps live ones", async () => {
        const {database, jobs, config, watch, device} = await setUp();
        watch.issueLinkCode(device, hourAgo());
        const live = watch.issueLinkCode(device);

        await runCleanup(config, jobs);

        const {count} = database
            .prepare("SELECT COUNT(*) AS count FROM watch_link_codes")
            .get() as {
            count: number;
        };
        expect(count).toBe(1);
        expect(watch.claimLinkCode(live.code)?.deviceId).toBe(device.deviceId);
    });

    it("keeps a delivered book listed, and lists an unsynced book purged by expiry as expired", async () => {
        const context = await setUp();
        const {jobs, config, watch, device} = context;
        const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
        const delivered = await addReadyBook(context, device.id, "delivered-book", future);
        const [file] = jobs.listWatchChapters("delivered-book");
        await watch.acknowledgeBook(device, delivered, [file!.chapterId]);
        const unsynced = await addReadyBook(
            context,
            device.id,
            "unsynced-book",
            hourAgo().toISOString()
        );

        await runCleanup(config, jobs);

        expect(watch.listLibrary(device, 0).b).toMatchObject([
            {id: delivered, s: "delivered"},
            {id: unsynced, s: "expired"}
        ]);
        await expect(access(join(context.storageRoot, "jobs", "unsynced-book"))).rejects.toThrow();
    });
});
