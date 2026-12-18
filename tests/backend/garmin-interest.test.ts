import {join} from "node:path";
import {describe, expect, it} from "vitest";
import {hashBrowserJobAccessToken} from "../../server/utils/backend/ids";
import {createQueuedJob, createRepository, registerBackendTestHooks} from "./helpers";

registerBackendTestHooks();

const RANGE = ["2026-07-01T00:00:00.000Z", "2026-08-01T00:00:00.000Z"] as const;

const createReadyJob = async () => {
    const context = await createRepository();
    createQueuedJob(context.jobs, context.storageRoot);
    context.jobs.claimQueuedJob(new Date().toISOString());
    context.jobs.markReady(
        "internal-job-id",
        join(context.storageRoot, "jobs", "internal-job-id", "output", "book.zip"),
        null,
        "2026-07-11T12:00:00.000Z",
        "2026-07-11T13:00:00.000Z"
    );

    return context;
};

describe("garmin interest", () => {
    it("records one tick per ready split job, however often it is ticked", async () => {
        const {jobs} = await createReadyJob();

        jobs.recordGarminInterest("public-job-id");
        jobs.recordGarminInterest("public-job-id");

        expect(jobs.garminInterestRate(...RANGE)).toEqual({ticks: 1, finishedSplitJobs: 1});
    });

    it("ignores a tick sent before the job was ready", async () => {
        const {storageRoot, jobs} = await createRepository();
        createQueuedJob(jobs, storageRoot);
        jobs.recordGarminInterest("public-job-id");
        jobs.claimQueuedJob(new Date().toISOString());
        jobs.markReady(
            "internal-job-id",
            join(storageRoot, "jobs", "internal-job-id", "output", "book.zip"),
            null,
            "2026-07-11T12:00:00.000Z",
            "2026-07-11T13:00:00.000Z"
        );

        expect(jobs.garminInterestRate(...RANGE)).toEqual({ticks: 0, finishedSplitJobs: 1});
    });

    it("keeps counting a ticked job after it expires, and only inside the range", async () => {
        const {jobs} = await createReadyJob();
        jobs.recordGarminInterest("public-job-id");
        jobs.markExpired("internal-job-id", "2026-07-11T13:00:00.000Z");

        expect(jobs.garminInterestRate(...RANGE)).toEqual({ticks: 1, finishedSplitJobs: 1});
        expect(
            jobs.garminInterestRate("2026-07-12T00:00:00.000Z", "2026-08-01T00:00:00.000Z")
        ).toEqual({ticks: 0, finishedSplitJobs: 0});
    });

    it("leaves watch-bound jobs and jobs purged before they finished out of the rate", async () => {
        const {storageRoot, jobs} = await createReadyJob();
        jobs.createJob({
            publicJobId: "watch-job-id",
            internalId: "watch-internal-id",
            kind: "split",
            displayFilename: "Watch.m4b",
            sourceFormat: "m4b",
            outputFormat: "mp3",
            fileSize: 100,
            email: "reader@example.test",
            sourcePath: join(storageRoot, "jobs", "watch-internal-id", "source", "source.m4b"),
            createdAt: "2026-07-11T11:00:00.000Z",
            browserJobAccessTokenHash: hashBrowserJobAccessToken("watch-token"),
            splitWithoutChapters: false,
            watchDeviceId: 1
        });
        jobs.claimQueuedJob(new Date().toISOString());
        jobs.markReady(
            "watch-internal-id",
            join(storageRoot, "jobs", "watch-internal-id", "output"),
            null,
            "2026-07-11T12:00:00.000Z",
            "2026-07-18T12:00:00.000Z"
        );
        jobs.createJob({
            publicJobId: "purged-job-id",
            internalId: "purged-internal-id",
            kind: "split",
            displayFilename: "Purged.m4b",
            sourceFormat: "m4b",
            outputFormat: "m4b",
            fileSize: 100,
            email: "reader@example.test",
            sourcePath: join(storageRoot, "jobs", "purged-internal-id", "source", "source.m4b"),
            createdAt: "2026-07-11T11:00:00.000Z",
            browserJobAccessTokenHash: hashBrowserJobAccessToken("purged-token"),
            splitWithoutChapters: false
        });
        jobs.markExpired("purged-internal-id", "2026-07-11T12:00:00.000Z");

        expect(jobs.garminInterestRate(...RANGE)).toEqual({ticks: 0, finishedSplitJobs: 1});
    });
});
