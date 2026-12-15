import type {CreateJobInput, JobRepository} from "../../server/utils/backend/database";
import {describe, expect, it} from "vitest";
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

        library.revokeDevice(library.authenticateDevice(token)!);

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

        library.revokeDevice(device, issuedAt);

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

        return {jobs, library, device, token};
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
});
