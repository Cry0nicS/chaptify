import type {JobStatusResponse} from "../shared/utils/types";
import {readFile} from "node:fs/promises";
import {join} from "node:path";
import {afterEach, describe, expect, it, vi} from "vitest";
import {effectScope, nextTick, ref} from "vue";
import {useFocusOn} from "../app/composables/use-focus-on";
import {ACTIVE_JOB_STORAGE_KEY, useJobStatus} from "../app/composables/use-job-status";
import {useJobUpload} from "../app/composables/use-job-upload";
import {useJobWorkflow} from "../app/composables/use-job-workflow";
import {toFrontendApiError} from "../app/utils/api-errors";
import {formatExpiration} from "../app/utils/date-format";
import {validateEmailAddress} from "../app/utils/email";
import {validateAudiobookFile} from "../app/utils/file-validation";
import {formatFileSize} from "../app/utils/format-file-size";
import {
    hasGarminInterest,
    offersGarminInterest,
    rememberGarminInterest
} from "../app/utils/garmin-interest";
import {
    deletedNotice,
    emailNotice,
    goneNotice,
    progressNote,
    queuedNotice,
    readyNotice,
    retentionNote,
    uploadFormCopy
} from "../app/utils/job-copy";
import {
    clampProgress,
    displayProcessingProgress,
    hasChapterProgress,
    monotonicProgress
} from "../app/utils/progress";
import {checkWatchCode, normalizeWatchCode, validateWatchCode} from "../app/utils/watch-code";

class MemoryStorage implements Storage {
    private readonly values = new Map<string, string>();

    public get length() {
        return this.values.size;
    }

    public clear() {
        this.values.clear();
    }

    public getItem(key: string) {
        return this.values.get(key) ?? null;
    }

    public key(index: number) {
        return Array.from(this.values.keys())[index] ?? null;
    }

    public removeItem(key: string) {
        this.values.delete(key);
    }

    public setItem(key: string, value: string) {
        this.values.set(key, value);
    }
}

interface FakeProgressEvent {
    lengthComputable: boolean;
    loaded: number;
    total: number;
}

type FakeXhrEventName = "load" | "error" | "abort" | "timeout";
type FakeXhrEventListener = () => void;
type FakeProgressListener = (event: FakeProgressEvent) => void;

class FakeXhrUpload {
    private readonly progressListeners = new Set<FakeProgressListener>();

    public addEventListener(_type: "progress", listener: FakeProgressListener) {
        this.progressListeners.add(listener);
    }

    public removeEventListener(_type: "progress", listener: FakeProgressListener) {
        this.progressListeners.delete(listener);
    }

    public emitProgress(event: FakeProgressEvent) {
        for (const listener of this.progressListeners) {
            listener(event);
        }
    }
}

class FakeXhr {
    public status = 0;
    public responseText = "";
    public timeout = 0;
    public readonly upload = new FakeXhrUpload();
    public sentBody: FormData | null = null;
    public aborted = false;
    private readonly listeners = new Map<FakeXhrEventName, Set<FakeXhrEventListener>>();

    public open(_method: string, _url: string) {}

    public send(body: FormData) {
        this.sentBody = body;
    }

    public abort() {
        this.aborted = true;
        this.emit("abort");
    }

    public addEventListener(type: FakeXhrEventName, listener: FakeXhrEventListener) {
        const listeners = this.listeners.get(type) || new Set<FakeXhrEventListener>();
        listeners.add(listener);
        this.listeners.set(type, listeners);
    }

    public removeEventListener(type: FakeXhrEventName, listener: FakeXhrEventListener) {
        this.listeners.get(type)?.delete(listener);
    }

    public emit(type: FakeXhrEventName) {
        for (const listener of this.listeners.get(type) || []) {
            listener();
        }
    }
}

const makeJob = (overrides: Partial<JobStatusResponse> = {}): JobStatusResponse => ({
    jobId: "public-job-id-123456",
    status: "queued",
    progress: 0,
    currentChapter: null,
    totalChapters: null,
    createdAt: "2026-07-11T12:00:00.000Z",
    completedAt: null,
    expiresAt: null,
    emailStatus: "pending",
    error: null,
    watchBound: false,
    ...overrides
});

const makeStoredJob = (jobId = "public-job-id-123456") =>
    JSON.stringify({
        jobId,
        jobAccessToken: "browser-access-token-12345678901234567890"
    });

/** The body Nitro really sends for a public error: a top-level `error: true`, the error in `data`. */
const makeNitroErrorBody = (statusCode: number, code: string, message: string) => ({
    error: true,
    url: "http://localhost:3000/api/jobs",
    statusCode,
    statusMessage: "Server Error",
    message: "Server Error",
    data: {error: {code, message}}
});

/** What a failed `$fetch` throws: an error whose `data` is the response body. */
const makeFetchError = (statusCode: number, data: unknown) =>
    Object.assign(new Error(`[POST] "/api/watch-codes/check": ${statusCode}`), {statusCode, data});

const WATCH_CODE_INVALID_BODY = makeNitroErrorBody(
    400,
    "WATCH_CODE_INVALID",
    "The watch code is invalid, expired or already used."
);

afterEach(() => {
    vi.useRealTimers();
});

describe("frontend validation and formatting", () => {
    it("validates audiobook extensions without reading file contents", () => {
        expect(validateAudiobookFile(new File(["x"], "book.mp3")).valid).toBe(true);
        expect(validateAudiobookFile(new File(["x"], "book.m4b")).valid).toBe(true);
        expect(validateAudiobookFile(new File(["x"], "book.wav")).message).toContain("M4B or MP3");
    });

    it("formats file sizes and expiration timestamps safely", () => {
        expect(formatFileSize(0)).toBe("0 B");
        expect(formatFileSize(1024 * 1024)).toBe("1 MB");
        expect(formatExpiration("not-a-date")).toBeNull();
        expect(formatExpiration("2026-07-11T12:00:00.000Z")).toEqual(expect.any(String));
    });

    it("uses shared email validation rules", () => {
        expect(validateEmailAddress(" reader@example.test ")).toBeNull();
        expect(validateEmailAddress("not-an-email")).toBe("Enter a valid email address.");
    });

    it("maps public backend errors to safe guidance", () => {
        expect(
            toFrontendApiError({
                data: {
                    error: {
                        code: "NO_CHAPTERS_FOUND",
                        message: "No embedded chapter metadata was found in this audiobook."
                    }
                }
            }).guidance
        ).toContain("embedded chapter markers");
        expect(toFrontendApiError("<html>bad gateway</html>").code).toBe("UNKNOWN_ERROR");
    });

    it("reads the public error out of a real Nitro error body", () => {
        const fromBody = toFrontendApiError(WATCH_CODE_INVALID_BODY);

        expect(fromBody.code).toBe("WATCH_CODE_INVALID");
        expect(fromBody.message).toBe("The watch code is invalid, expired or already used.");
        expect(fromBody.guidance).toContain("Add a book");

        // A failed $fetch wraps the same body in `error.data`.
        const fromFetch = toFrontendApiError(
            makeFetchError(
                409,
                makeNitroErrorBody(
                    409,
                    "WATCH_LIBRARY_FULL",
                    "The watch already has books waiting."
                )
            )
        );

        expect(fromFetch.code).toBe("WATCH_LIBRARY_FULL");
        expect(fromFetch.guidance).toContain("Sync now");
        expect(toFrontendApiError({error: true, data: {error: true}}).code).toBe("UNKNOWN_ERROR");
    });

    it("clamps and preserves progress display", () => {
        expect(clampProgress(120)).toBe(100);
        expect(clampProgress(-5)).toBe(0);
        expect(monotonicProgress(80, 25)).toBe(80);
        expect(displayProcessingProgress("processing", 98, 100)).toBe(99);
        expect(displayProcessingProgress("ready", 98, 100)).toBe(100);
        expect(hasChapterProgress(4, 18)).toBe(true);
        expect(hasChapterProgress(19, 18)).toBe(false);
    });
});

describe("upload composable", () => {
    it("parses successful upload responses and tracks real progress", async () => {
        const xhr = new FakeXhr();
        const {progress, uploadJob} = useJobUpload({createXhr: () => xhr});
        const uploadPromise = uploadJob({
            file: new File(["audio"], "book.mp3"),
            email: "reader@example.test"
        });

        xhr.upload.emitProgress({lengthComputable: true, loaded: 2, total: 4});
        expect(progress.value.percent).toBe(50);
        xhr.status = 202;
        xhr.responseText = JSON.stringify({
            jobId: "public-job-id-123456",
            status: "queued",
            createdAt: "2026-07-11T12:00:00.000Z",
            jobAccessToken: "browser-access-token-12345678901234567890"
        });
        xhr.emit("load");

        await expect(uploadPromise).resolves.toMatchObject({
            ok: true,
            data: {jobId: "public-job-id-123456"}
        });
        expect(progress.value.percent).toBe(100);
        expect(xhr.sentBody?.get("email")).toBe("reader@example.test");
        expect(xhr.sentBody?.get("file")).toBeInstanceOf(File);
    });

    it("sends a watch code only when the reader entered one", async () => {
        const sentCode = async (watchCode: string) => {
            const xhr = new FakeXhr();
            const {uploadJob} = useJobUpload({
                createXhr: () => xhr,
                checkWatchCode: async () => null
            });
            void uploadJob({
                file: new File(["audio"], "book.mp3"),
                email: "reader@example.test",
                outputFormat: "mp3",
                watchCode
            });
            await nextTick();
            xhr.emit("abort");

            return xhr.sentBody?.get("watchCode") ?? null;
        };

        expect(await sentCode(" abc234 ")).toBe("ABC234");
        expect(await sentCode("knt-jvm")).toBe("KNTJVM");
        expect(await sentCode("  ")).toBeNull();
    });

    it("checks a watch code before the upload and sends nothing when it is rejected", async () => {
        const createXhr = vi.fn(() => new FakeXhr());
        const rejection = toFrontendApiError(WATCH_CODE_INVALID_BODY);
        const check = vi.fn(async () => rejection);
        const {isUploading, uploadJob} = useJobUpload({createXhr, checkWatchCode: check});
        const upload = (watchCode: string) =>
            uploadJob({
                file: new File(["audio"], "book.mp3"),
                email: "reader@example.test",
                outputFormat: "mp3",
                watchCode
            });

        await expect(upload("knt jvm")).resolves.toMatchObject({
            ok: false,
            failure: {error: {code: "WATCH_CODE_INVALID", message: rejection.message}}
        });
        expect(check).toHaveBeenCalledWith("KNTJVM");

        // A code no watch can show is refused without asking the server at all.
        check.mockClear();
        await expect(upload("ABC1O4")).resolves.toMatchObject({
            ok: false,
            failure: {error: {code: "WATCH_CODE_INVALID"}}
        });
        expect(check).not.toHaveBeenCalled();
        expect(createXhr).not.toHaveBeenCalled();
        expect(isUploading.value).toBe(false);
    });

    it("does not start an upload that was canceled while its watch code was checked", async () => {
        const createXhr = vi.fn(() => new FakeXhr());
        let passCheck: (value: null) => void = () => {};
        const {abortUpload, isUploading, uploadJob} = useJobUpload({
            createXhr,
            checkWatchCode: () =>
                new Promise<null>((resolve) => {
                    passCheck = resolve;
                })
        });
        const uploadPromise = uploadJob({
            file: new File(["audio"], "book.mp3"),
            email: "reader@example.test",
            outputFormat: "mp3",
            watchCode: "KNTJVM"
        });

        expect(isUploading.value).toBe(true);
        abortUpload();
        passCheck(null);

        await expect(uploadPromise).resolves.toMatchObject({
            ok: false,
            failure: {error: {code: "NETWORK_ERROR"}}
        });
        expect(createXhr).not.toHaveBeenCalled();
        expect(isUploading.value).toBe(false);
    });

    it("shows the server's message for a real Nitro error body", async () => {
        const xhr = new FakeXhr();
        const {uploadJob} = useJobUpload({createXhr: () => xhr});
        const uploadPromise = uploadJob({
            file: new File(["audio"], "book.mp3"),
            email: "reader@example.test",
            outputFormat: "mp3"
        });

        xhr.status = 400;
        xhr.responseText = JSON.stringify(WATCH_CODE_INVALID_BODY);
        xhr.emit("load");

        await expect(uploadPromise).resolves.toMatchObject({
            ok: false,
            failure: {
                error: {
                    code: "WATCH_CODE_INVALID",
                    message: "The watch code is invalid, expired or already used.",
                    statusCode: 400
                }
            }
        });
    });

    it("parses backend error bodies without exposing raw payloads", async () => {
        const xhr = new FakeXhr();
        const {uploadJob} = useJobUpload({createXhr: () => xhr});
        const uploadPromise = uploadJob({
            file: new File(["audio"], "book.mp3"),
            email: "reader@example.test"
        });

        xhr.status = 413;
        xhr.responseText = JSON.stringify({
            data: {
                error: {
                    code: "FILE_TOO_LARGE",
                    message: "The uploaded audiobook is larger than the configured limit."
                }
            }
        });
        xhr.emit("load");

        await expect(uploadPromise).resolves.toMatchObject({
            ok: false,
            failure: {
                error: {
                    code: "FILE_TOO_LARGE",
                    statusCode: 413
                }
            }
        });
    });
});

describe("job status composable", () => {
    it("polls through queued and processing states, then stops at ready", async () => {
        vi.useFakeTimers();
        const responses = [
            makeJob({status: "queued"}),
            makeJob({status: "processing", progress: 25}),
            makeJob({
                status: "ready",
                progress: 100,
                completedAt: "2026-07-11T12:30:00.000Z",
                expiresAt: "2026-07-12T00:30:00.000Z",
                emailStatus: "sent"
            })
        ];
        const fetchJobStatus = vi.fn(async () => responses.shift());
        const storage = new MemoryStorage();
        const scope = effectScope();

        const status = scope.run(() => useJobStatus({fetchJobStatus, intervalMs: 10, storage}));

        if (!status) {
            throw new Error("Expected composable result");
        }

        status.startPolling("public-job-id-123456", "browser-access-token-12345678901234567890");
        await nextTick();
        await vi.advanceTimersByTimeAsync(10);
        await vi.advanceTimersByTimeAsync(10);

        expect(fetchJobStatus).toHaveBeenCalledTimes(3);
        expect(status.job.value?.status).toBe("ready");
        expect(status.isPolling.value).toBe(false);
        expect(storage.getItem(ACTIVE_JOB_STORAGE_KEY)).toBe(makeStoredJob("public-job-id-123456"));
        scope.stop();
    });

    it("keeps polling when the ZIP is ready but email delivery is pending", async () => {
        vi.useFakeTimers();
        const responses = [
            makeJob({
                status: "ready",
                progress: 100,
                completedAt: "2026-07-11T12:30:00.000Z",
                expiresAt: "2026-07-12T00:30:00.000Z",
                emailStatus: "pending"
            }),
            makeJob({
                status: "ready",
                progress: 100,
                completedAt: "2026-07-11T12:30:00.000Z",
                expiresAt: "2026-07-12T00:30:00.000Z",
                emailStatus: "sent"
            })
        ];
        const fetchJobStatus = vi.fn(async () => responses.shift());
        const scope = effectScope();
        const status = scope.run(() =>
            useJobStatus({
                fetchJobStatus,
                intervalMs: 10,
                storage: new MemoryStorage()
            })
        );

        if (!status) {
            throw new Error("Expected composable result");
        }

        status.startPolling("public-job-id-123456", "browser-access-token-12345678901234567890");
        await nextTick();
        expect(status.isPolling.value).toBe(true);
        await vi.advanceTimersByTimeAsync(10);

        expect(fetchJobStatus).toHaveBeenCalledTimes(2);
        expect(status.job.value?.emailStatus).toBe("sent");
        expect(status.isPolling.value).toBe(false);
        scope.stop();
    });

    it("keeps temporary polling failures recoverable", async () => {
        vi.useFakeTimers();
        const fetchJobStatus = vi
            .fn()
            .mockRejectedValueOnce(new Error("network"))
            .mockResolvedValueOnce(makeJob({status: "processing", progress: 40}));
        const scope = effectScope();
        const status = scope.run(() =>
            useJobStatus({
                fetchJobStatus,
                intervalMs: 10,
                storage: new MemoryStorage()
            })
        );

        if (!status) {
            throw new Error("Expected composable result");
        }

        status.startPolling("public-job-id-123456", "browser-access-token-12345678901234567890");
        await nextTick();
        expect(status.transientError.value).toContain("Retrying");
        await vi.advanceTimersByTimeAsync(10);
        expect(status.job.value?.status).toBe("processing");
        expect(status.transientError.value).toBeNull();
        scope.stop();
    });

    it("recovers an active job from session storage and clears invalid jobs", async () => {
        const storage = new MemoryStorage();
        storage.setItem(ACTIVE_JOB_STORAGE_KEY, makeStoredJob("public-job-id-123456"));
        const fetchJobStatus = vi.fn(async () => makeJob({status: "expired"}));
        const scope = effectScope();
        const status = scope.run(() => useJobStatus({fetchJobStatus, storage}));

        if (!status) {
            throw new Error("Expected composable result");
        }

        await expect(status.recoverActiveJob()).resolves.toMatchObject({status: "expired"});
        expect(status.job.value?.status).toBe("expired");
        status.clearActiveJob();
        expect(storage.getItem(ACTIVE_JOB_STORAGE_KEY)).toBeNull();
        scope.stop();

        storage.setItem(ACTIVE_JOB_STORAGE_KEY, makeStoredJob("missing-job-id-123456"));
        const notFound = Object.assign(new Error("not found"), {statusCode: 404});
        const secondScope = effectScope();
        const missingStatus = secondScope.run(() =>
            useJobStatus({
                fetchJobStatus: vi.fn(async () => {
                    throw notFound;
                }),
                storage
            })
        );

        if (!missingStatus) {
            throw new Error("Expected composable result");
        }

        await missingStatus.recoverActiveJob();
        expect(storage.getItem(ACTIVE_JOB_STORAGE_KEY)).toBeNull();
        secondScope.stop();
    });

    it("keeps the split and convert workflows' active jobs apart", async () => {
        const storage = new MemoryStorage();
        const fetchJobStatus = vi.fn(async () => makeJob({status: "ready", emailStatus: "sent"}));
        const scope = effectScope();
        const [split, convert] = scope.run(() => [
            useJobStatus({fetchJobStatus, storage}),
            useJobStatus({fetchJobStatus, storage, storageKey: "chaptify.activeConvertJob"})
        ]) ?? [null, null];

        if (!split || !convert) {
            throw new Error("Expected composable results");
        }

        split.startPolling("public-job-id-123456", "browser-access-token-12345678901234567890");
        await nextTick();

        // The convert page must not restore the homepage's job as its own result.
        await expect(convert.recoverActiveJob()).resolves.toBeNull();
        expect(convert.activeJobId.value).toBeNull();
        await expect(split.recoverActiveJob()).resolves.toMatchObject({status: "ready"});
        expect(storage.getItem(ACTIVE_JOB_STORAGE_KEY)).toBe(makeStoredJob("public-job-id-123456"));
        scope.stop();
    });

    it("cancels polling when its Vue scope is disposed", async () => {
        vi.useFakeTimers();
        const fetchJobStatus = vi.fn(async () => makeJob({status: "queued"}));
        const scope = effectScope();
        const status = scope.run(() =>
            useJobStatus({
                fetchJobStatus,
                intervalMs: 10,
                storage: new MemoryStorage()
            })
        );

        if (!status) {
            throw new Error("Expected composable result");
        }

        status.startPolling("public-job-id-123456", "browser-access-token-12345678901234567890");
        await nextTick();
        scope.stop();
        await vi.advanceTimersByTimeAsync(50);

        expect(fetchJobStatus).toHaveBeenCalledTimes(1);
        expect(status.isPolling.value).toBe(false);
    });
});

describe("watch code", () => {
    it("normalises what the reader typed or pasted", () => {
        expect(normalizeWatchCode(" kntjvm ")).toBe("KNTJVM");
        expect(normalizeWatchCode("KNT-JVM")).toBe("KNTJVM");
        expect(normalizeWatchCode("knt jvm")).toBe("KNTJVM");
        expect(normalizeWatchCode("KNT–JVM\n")).toBe("KNTJVM");
        expect(normalizeWatchCode("   ")).toBe("");
    });

    it("refuses a code no watch can have shown, with a message for the field", () => {
        expect(validateWatchCode("")).toBeNull();
        expect(validateWatchCode("KNTJVM")).toBeNull();
        expect(validateWatchCode("ABC234")).toBeNull();

        for (const wrong of ["ABC", "KNTJVMX", "ABC1Z4", "ABCO23", "ABCI23", "ABCL23", "ABC02Z"]) {
            expect(validateWatchCode(wrong)).toContain("6 letters and digits");
        }
    });

    it("lets the upload start only when the check route passes the code", async () => {
        const post = vi.fn(async () => undefined);

        await expect(checkWatchCode("KNTJVM", post)).resolves.toBeNull();
        expect(post).toHaveBeenCalledWith({watchCode: "KNTJVM"});

        await expect(
            checkWatchCode("KNTJVM", async () => {
                throw makeFetchError(400, WATCH_CODE_INVALID_BODY);
            })
        ).resolves.toMatchObject({
            code: "WATCH_CODE_INVALID",
            message: "The watch code is invalid, expired or already used."
        });

        const full = await checkWatchCode("KNTJVM", async () => {
            throw makeFetchError(
                409,
                makeNitroErrorBody(
                    409,
                    "WATCH_LIBRARY_FULL",
                    "The watch already has books waiting."
                )
            );
        });

        expect(full?.code).toBe("WATCH_LIBRARY_FULL");
        expect(full?.guidance).toContain("Sync now");
        expect(full?.guidance).toContain("Wi‑Fi");

        // No verdict (rate limit, network failure, server error) still stops the upload, retryably.
        for (const failure of [
            makeFetchError(429, {error: true, statusCode: 429, message: "Too Many"}),
            new TypeError("Failed to fetch"),
            makeFetchError(500, {error: true, statusCode: 500, message: "Server Error"})
        ]) {
            await expect(
                checkWatchCode("KNTJVM", async () => {
                    throw failure;
                })
            ).resolves.toEqual({
                code: "NETWORK_ERROR",
                message: "The watch code could not be checked.",
                guidance: "Nothing was uploaded. Try again in a moment."
            });
        }
    });

    it("gives the check a time limit, so a stalled one cannot hang the form", async () => {
        const fetch = vi.fn(async (_url: string, _options: {timeout?: number}) => undefined);
        vi.stubGlobal("$fetch", fetch);

        await expect(checkWatchCode("KNTJVM")).resolves.toBeNull();
        expect(fetch.mock.calls[0]?.[1].timeout).toBe(10_000);
        vi.unstubAllGlobals();
    });
});

describe("deleting a ready job", () => {
    /** A ready split job on the home page, with the status and deletion composables stubbed. */
    const mountReadyFlow = async (runDeletion: () => Promise<boolean>) => {
        const job = ref<JobStatusResponse | null>(null);
        const activeJobId = ref<string | null>("public-job-id-123456");
        const activeJobAccessToken = ref<string | null>(
            "browser-access-token-12345678901234567890"
        );
        const deleteError = ref<string | null>(null);
        const startPolling = vi.fn();
        vi.stubGlobal("useRuntimeConfig", () => ({public: {watchDelivery: true}}));
        vi.stubGlobal("useJobUpload", useJobUpload);
        vi.stubGlobal("useJobStatus", () => ({
            activeJobAccessToken,
            activeJobId,
            clearActiveJob: () => {
                activeJobId.value = null;
                activeJobAccessToken.value = null;
            },
            isRecovering: ref(false),
            job,
            recoverActiveJob: vi.fn(),
            startPolling,
            stopPolling: vi.fn(),
            transientError: ref(null)
        }));
        vi.stubGlobal("useJobDeletion", () => ({
            isDeleting: ref(false),
            deleted: ref(false),
            deleteError,
            runDeletion: async () => {
                const removed = await runDeletion();
                deleteError.value = removed ? null : "Something went wrong.";

                return removed;
            },
            resetDeletion: vi.fn()
        }));
        // Outside a component the mount hooks only warn.
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const scope = effectScope();
        const flow = scope.run(() => useJobWorkflow());

        if (!flow) {
            throw new Error("Expected composable result");
        }

        job.value = makeJob({
            status: "ready",
            progress: 100,
            emailStatus: "sent",
            watchBound: true
        });
        await nextTick();

        const unmount = () => {
            scope.stop();
            warn.mockRestore();
            vi.unstubAllGlobals();
        };

        return {flow, job, activeJobId, deleteError, startPolling, unmount};
    };

    it("leaves a new upload alone when an old deletion fails after starting over", async () => {
        let failDeletion: (removed: boolean) => void = () => {};
        const {flow, activeJobId, startPolling, unmount} = await mountReadyFlow(
            () =>
                new Promise<boolean>((resolve) => {
                    failDeletion = resolve;
                })
        );
        const deletion = flow.deleteReadyJob();

        flow.startOver();
        failDeletion(false);
        await deletion;

        expect(startPolling).not.toHaveBeenCalled();
        expect(activeJobId.value).toBeNull();
        expect(flow.workflow.value).toEqual({status: "idle"});
        unmount();
    });

    it("shows that the files are already gone instead of an error", async () => {
        // What the server answers once the watch has collected the book: 404, so no deletion.
        const {flow, job, deleteError, startPolling, unmount} = await mountReadyFlow(
            async () => false
        );
        await flow.deleteReadyJob();

        expect(startPolling).toHaveBeenCalledWith("public-job-id-123456");
        expect(deleteError.value).toBe("Something went wrong.");

        // The status read that follows reports the purged book.
        job.value = makeJob({status: "expired", progress: 100, watchBound: true});
        await nextTick();

        expect(flow.workflow.value.status).toBe("expired");
        expect(deleteError.value).toBeNull();
        unmount();
    });
});

describe("job copy", () => {
    const EXPIRATION = "Thursday, December 24, 2026 at 10:28 AM";
    const ZIP_WORDING = /zip|download|link|12 hours|twelve|archive/i;

    /** Every text a job can show from upload to the end, in all three email states. */
    const allCopy = (overrides: Partial<JobStatusResponse>, kind: "split" | "convert" = "split") =>
        (["pending", "sent", "failed"] as const)
            .flatMap((emailStatus) => {
                const job = makeJob({...overrides, emailStatus});

                return [
                    progressNote(job, kind),
                    retentionNote(job, EXPIRATION),
                    retentionNote(job, null),
                    ...[
                        queuedNotice(job, "re****@e***.test"),
                        queuedNotice(job, null),
                        readyNotice(job, kind),
                        emailNotice(job),
                        goneNotice(job),
                        deletedNotice(job)
                    ].flatMap((notice) => [notice.title, notice.description])
                ];
            })
            .join("\n");

    it("never promises a watch-bound job a ZIP, a download link or twelve hours", () => {
        expect(allCopy({watchBound: true})).not.toMatch(ZIP_WORDING);
        expect(Object.values(uploadFormCopy(true)).join("\n")).not.toMatch(ZIP_WORDING);
        expect(uploadFormCopy(true).retention).toContain("7 days");

        // The ZIP and convert flows keep their own words.
        expect(allCopy({watchBound: false})).toContain("The ZIP download link will be sent");
        expect(allCopy({watchBound: false}, "convert")).toContain("Your converted file is ready");
        expect(uploadFormCopy(false).retention).toContain("12 hours");
    });

    it("tells the reader of a ready watch book to sync from the watch, and until when", () => {
        const job = makeJob({status: "ready", watchBound: true, emailStatus: "sent"});
        const ready = readyNotice(job, "split");

        expect(ready.title).toBe("Ready for your watch");
        expect(ready.description).toContain("choose “Sync now”");
        expect(ready.description).toContain("Wi‑Fi");
        expect(retentionNote(job, EXPIRATION)).toContain(`until ${EXPIRATION} at the latest`);
        expect(queuedNotice(job, "re****@e***.test").description).toContain("re****@e***.test");
    });

    it("says only that the server copy is gone once a watch book has left the server", () => {
        const gone = goneNotice(makeJob({status: "expired", watchBound: true}));

        expect(gone.title).toBe("No longer on our server");
        expect(gone.title + gone.description).not.toMatch(/expired/i);
        expect(gone.description).toContain("already collected stays on the watch");
        expect(deletedNotice(makeJob({watchBound: true})).description).toContain(
            "stays on the watch"
        );
        expect(goneNotice(makeJob({status: "expired"})).title).toBe("Download expired");
    });
});

describe("garmin interest checkbox", () => {
    it("is offered only while watch delivery is off, never next to the code field", () => {
        const offer = {
            watchDelivery: false,
            kind: "split" as const,
            job: makeJob({status: "ready"}),
            canBrowserDownload: true
        };

        expect(offersGarminInterest(offer)).toBe(true);
        expect(offersGarminInterest({...offer, watchDelivery: true})).toBe(false);
        expect(offersGarminInterest({...offer, kind: "convert"})).toBe(false);
        expect(offersGarminInterest({...offer, canBrowserDownload: false})).toBe(false);
        expect(
            offersGarminInterest({...offer, job: makeJob({status: "ready", watchBound: true})})
        ).toBe(false);
    });

    it("keeps the tick for a reload of the same job", () => {
        const storage = new MemoryStorage();

        expect(hasGarminInterest(storage, "public-job-id-123456")).toBe(false);
        rememberGarminInterest(storage, "public-job-id-123456", true);
        expect(hasGarminInterest(storage, "public-job-id-123456")).toBe(true);
        expect(hasGarminInterest(storage, "another-job-id-123456")).toBe(false);
        rememberGarminInterest(storage, "public-job-id-123456", false);
        expect(hasGarminInterest(storage, "public-job-id-123456")).toBe(false);
        expect(hasGarminInterest(undefined, "public-job-id-123456")).toBe(false);
    });
});

describe("focus after an action", () => {
    it("moves focus to the target each time the source turns truthy", async () => {
        const focus = vi.fn();
        const source = ref<string | null>(null);
        const target = ref<HTMLElement | null>({focus} as unknown as HTMLElement);
        const scope = effectScope();

        scope.run(() => useFocusOn(source, target));
        source.value = "The upload could not be accepted.";
        await nextTick();
        expect(focus).toHaveBeenCalledTimes(1);

        source.value = null;
        await nextTick();
        expect(focus).toHaveBeenCalledTimes(1);

        source.value = "Another error";
        await nextTick();
        expect(focus).toHaveBeenCalledTimes(2);
        scope.stop();
    });
});

describe("native browser download", () => {
    it("creates a grant before native navigation and does not use Blob buffering", async () => {
        // The browser-download logic lives in the useJobWorkflow composable (extracted from the
        // page); assert against its source.
        const workflowSource = await readFile(
            join(process.cwd(), "app", "composables", "use-job-workflow.ts"),
            "utf8"
        );

        expect(workflowSource).not.toContain(".blob()");
        expect(workflowSource).not.toContain("createObjectURL");
        expect(workflowSource).not.toContain('tokenInput.name = "jobAccessToken"');
        expect(workflowSource).toContain("browserDownloadGrantResponseSchema.parse");
        expect(workflowSource).toContain("window.location.assign(parsed.downloadUrl)");
    });
});
