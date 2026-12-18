import type {BackendConfig} from "./config";
import type {JobRecord, JobRepository} from "./database";
import {readdir, stat} from "node:fs/promises";
import {join} from "node:path";
import {ensurePathInside, safeRemoveInside} from "./paths";
import {cleanupJobFiles} from "./storage";

const ABANDONED_UPLOAD_AGE_MS = 60 * 60 * 1000;

// A watch that never received a book is forgotten after this long without contact.
const UNUSED_WATCH_DEVICE_AGE_MS = 30 * 24 * 60 * 60 * 1000;

// Stands in for the longest upload when NUXT_UPLOAD_MAX_SECONDS is 0, which means no time limit.
// shortcut: link codes are then kept a fixed 24 h, track running uploads if one ever runs longer
const UNBOUNDED_UPLOAD_SECONDS = 24 * 60 * 60;

// The part of an upload its time limit does not cover: before the body starts and up to the claim.
const LINK_CODE_CLAIM_MARGIN_MS = 5 * 60 * 1000;

const cleanupAbandonedUploads = async (storageRoot: string, nowMs: number) => {
    const uploadsDirectory = ensurePathInside(storageRoot, join(storageRoot, "uploads"));
    let entries: string[];

    try {
        entries = await readdir(uploadsDirectory);
    } catch {
        return;
    }

    for (const entry of entries) {
        const path = ensurePathInside(storageRoot, join(uploadsDirectory, entry));

        try {
            const stats = await stat(path);
            if (nowMs - stats.mtimeMs >= ABANDONED_UPLOAD_AGE_MS) {
                await safeRemoveInside(storageRoot, path);
            }
        } catch (error) {
            console.warn("Cleanup failed for an abandoned upload", {
                error: String(error)
            });
        }
    }
};

const cleanupOrphanJobDirectories = async (
    storageRoot: string,
    jobs: JobRepository,
    nowMs: number,
    minimumAgeMs: number
) => {
    const jobsDirectory = ensurePathInside(storageRoot, join(storageRoot, "jobs"));
    const knownIds = new Set(jobs.listKnownInternalIds());
    let entries: string[];

    try {
        entries = await readdir(jobsDirectory);
    } catch {
        return;
    }

    for (const entry of entries) {
        if (knownIds.has(entry)) {
            continue;
        }

        if (jobs.hasActiveStorageReservation(entry)) {
            continue;
        }

        try {
            const path = ensurePathInside(storageRoot, join(jobsDirectory, entry));
            const stats = await stat(path);
            if (minimumAgeMs > 0 && nowMs - stats.mtimeMs < minimumAgeMs) {
                continue;
            }

            await safeRemoveInside(storageRoot, path);
        } catch (error) {
            console.warn("Cleanup failed for an orphan job directory", {
                error: String(error)
            });
        }
    }
};

/**
 * Purges a job: deletes its files, marks it `expired` (revoking its download tokens and browser
 * grants), and releases its storage reservation. Shared by the user-triggered delete route, the
 * watch library and the cleanup expiry loop.
 *
 * Files go first, so a failed removal leaves the job `ready` for the next cleanup pass. Idempotent:
 * only the call that actually moved the job to `expired` releases the reservation and returns true.
 * The release is a no-op for a watch-bound job, which gave its reservation up when it became ready.
 * A watch book purged before the watch confirmed every file also loses its file rows (chapter
 * titles). Throws for any path outside the storage root.
 */
export const purgeJob = async (
    storageRoot: string,
    jobs: JobRepository,
    job: Pick<JobRecord, "internalId" | "outputPath">,
    now: string
): Promise<boolean> => {
    if (job.outputPath) {
        await safeRemoveInside(storageRoot, job.outputPath);
    }

    await cleanupJobFiles(storageRoot, job.internalId);
    // One transaction, so a crash cannot leave an expired book with its chapter titles.
    return jobs.transaction(() => {
        if (!jobs.markExpired(job.internalId, now)) {
            return false;
        }

        jobs.releaseStorageReservation(job.internalId, now);
        jobs.deleteUndeliveredWatchChapters();
        return true;
    });
};

/**
 * Removes expired ready output and failed-job leftovers from shared storage.
 *
 * Expired ready jobs lose their ZIP, job directory, and token hashes. Failed jobs keep their public
 * status row but lose temporary files. Each removal is best-effort so one bad directory does not
 * stop the worker from cleaning other jobs.
 */
const normalizeCleanupConfig = (
    config: BackendConfig | string
): Pick<
    BackendConfig,
    | "storageRoot"
    | "orphanJobDirectoryMinAgeMinutes"
    | "browserDownloadGrantUsedGraceSeconds"
    | "uploadMaxSeconds"
> =>
    typeof config === "string"
        ? {
              storageRoot: config,
              orphanJobDirectoryMinAgeMinutes: 30,
              browserDownloadGrantUsedGraceSeconds: 300,
              uploadMaxSeconds: 7_200
          }
        : config;

export const runCleanup = async (
    config: BackendConfig | string,
    jobs: JobRepository
): Promise<void> => {
    const cleanupConfig = normalizeCleanupConfig(config);
    const {storageRoot} = cleanupConfig;
    const now = new Date().toISOString();
    const nowMs = Date.now();
    const grantUsedBefore = new Date(
        nowMs - cleanupConfig.browserDownloadGrantUsedGraceSeconds * 1000
    ).toISOString();
    jobs.expirePendingEmails(now);
    jobs.releaseExpiredStorageReservations(now);
    jobs.purgeBrowserDownloadGrants(now, grantUsedBefore);
    // Chapter titles of any expired book a purge did not get to drop (one interrupted mid-way).
    jobs.deleteUndeliveredWatchChapters();
    // Dropped and acknowledged watch books are normally purged at once; listing them here retries
    // a failed purge.
    const expiredJobs = [...jobs.listExpiredReadyJobs(now), ...jobs.listDroppedReadyWatchJobs()];

    for (const job of expiredJobs) {
        try {
            if (await purgeJob(storageRoot, jobs, job, now)) {
                jobs.purgeBrowserDownloadGrants(now, grantUsedBefore);
            }
        } catch (error) {
            console.warn("Cleanup failed for an expired job", {
                jobId: job.publicJobId,
                error: String(error)
            });
        }
    }

    for (const job of jobs.listFailedJobsWithFiles()) {
        try {
            await cleanupJobFiles(storageRoot, job.internalId);
            jobs.releaseStorageReservation(job.internalId, now);
            jobs.anonymizeFailedJob(job.internalId);
        } catch (error) {
            console.warn("Cleanup failed for a failed job", {
                jobId: job.publicJobId,
                error: String(error)
            });
        }
    }

    // A link code only has to be unexpired when its upload starts, and is claimed when the upload
    // ends. So a code stays until no upload that started before its expiry can still be running.
    const longestUploadMs =
        (cleanupConfig.uploadMaxSeconds || UNBOUNDED_UPLOAD_SECONDS) * 1000 +
        LINK_CODE_CLAIM_MARGIN_MS;
    jobs.deleteStaleWatchRecords(
        new Date(nowMs - longestUploadMs).toISOString(),
        new Date(nowMs - UNUSED_WATCH_DEVICE_AGE_MS).toISOString()
    );

    await cleanupAbandonedUploads(storageRoot, nowMs);
    await cleanupOrphanJobDirectories(
        storageRoot,
        jobs,
        nowMs,
        cleanupConfig.orphanJobDirectoryMinAgeMinutes * 60 * 1000
    );
};
