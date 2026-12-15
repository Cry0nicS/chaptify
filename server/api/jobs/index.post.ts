import {rm} from "node:fs/promises";
import {z} from "zod";
import {outputFormatSchema, uploadMetadataSchema} from "../../../shared/utils/schemas";
import {createBackendContext} from "../../utils/backend/context";
import {PublicJobError} from "../../utils/backend/errors";
import {
    createBrowserJobAccessToken,
    createInternalId,
    createPublicId,
    hashBrowserJobAccessToken
} from "../../utils/backend/ids";
import {
    checkJobCreationLimit,
    checkUploadRateLimit,
    getClientIp,
    releaseUploadSlot,
    tryAcquireUploadSlot
} from "../../utils/backend/rate-limits";
import {
    calculateStorageReservationBytes,
    cleanupJobFiles,
    createJobStorage,
    detectUploadExtension,
    getAvailableStorageBytes
} from "../../utils/backend/storage";
import {
    classifyUploadRequestError,
    collectUploadedFilePaths,
    estimateUploadReservationBytes,
    MULTIPART_OVERHEAD_BYTES,
    parseMultipartUpload,
    parseUploadFields,
    uploadLimitsFromConfig
} from "../../utils/backend/upload-request";

/**
 * POST /api/jobs creates an asynchronous audiobook-processing job.
 *
 * The request must contain exactly one `file` upload and one `email` field. Multipart bytes are
 * streamed to a temporary upload path, moved into private job storage, and queued in SQLite; FFmpeg
 * work is performed later by the worker. The response returns the public job ID and the one-time
 * browser job-access token, while only the token hash is stored.
 */
export default defineEventHandler(async (event) => {
    // A watch code only has to be unexpired when the upload starts, not when it finishes.
    const startedAt = new Date();
    const {config, database, jobs, watch} = await createBackendContext();
    const clientIp = getClientIp(event, config.trustProxy);

    if (jobs.countQueuedJobs() >= config.maxQueuedJobs) {
        throw createError({
            statusCode: 503,
            statusMessage: "Queue capacity exceeded",
            data: {
                error: {
                    code: "QUEUE_CAPACITY_EXCEEDED",
                    message: "The processing queue is full. Please try again later."
                }
            }
        });
    }

    if (!tryAcquireUploadSlot(config.maxConcurrentUploads)) {
        throw createError({
            statusCode: 429,
            statusMessage: "Too many active uploads",
            data: {
                error: {
                    code: "UPLOAD_LIMIT_EXCEEDED",
                    message: "Too many uploads are active. Please try again shortly."
                }
            }
        });
    }

    const contentLength = Number(getHeader(event, "content-length") || 0);
    if (contentLength > config.maxUploadBytes + MULTIPART_OVERHEAD_BYTES) {
        releaseUploadSlot();
        throw createError({
            statusCode: 413,
            statusMessage: "File too large",
            data: {error: {code: "FILE_TOO_LARGE", message: "The uploaded file is too large."}}
        });
    }

    let tempPaths: string[] = [];
    let tempPath: string | null = null;
    const internalId = createInternalId();
    let reservationOwnerId: string | null = internalId;
    let storedInternalId: string | null = null;

    try {
        if (!checkUploadRateLimit(clientIp, config.perIpUploadLimit, 60 * 60 * 1000)) {
            throw createError({
                statusCode: 429,
                statusMessage: "Upload rate limit exceeded",
                data: {
                    error: {
                        code: "UPLOAD_RATE_LIMIT_EXCEEDED",
                        message: "Too many uploads were started from this network."
                    }
                }
            });
        }

        const availableBytes = await getAvailableStorageBytes(config.storageRoot);
        if (availableBytes === null && process.env.NODE_ENV === "production") {
            throw new PublicJobError("STORAGE_CAPACITY_EXCEEDED");
        }

        if (availableBytes !== null) {
            const now = new Date();
            const estimatedUploadBytes = estimateUploadReservationBytes(
                event,
                config.maxUploadBytes
            );
            const reservedBytes = calculateStorageReservationBytes(
                estimatedUploadBytes,
                config.storageReservationMultiplier,
                config.storageReservationSafetyBytes
            );
            const reserved = jobs.createStorageReservationIfCapacity(
                {
                    ownerId: internalId,
                    reservedBytes,
                    createdAt: now.toISOString(),
                    expiresAt: new Date(
                        now.getTime() + config.storageReservationTtlMinutes * 60 * 1000
                    ).toISOString()
                },
                availableBytes
            );

            if (!reserved) {
                throw new PublicJobError("STORAGE_CAPACITY_EXCEEDED");
            }
        } else {
            reservationOwnerId = null;
        }

        const parsed = await parseMultipartUpload(
            event,
            config.storageRoot,
            uploadLimitsFromConfig(config),
            (path) => {
                tempPaths.push(path);
            }
        );
        tempPaths = collectUploadedFilePaths(parsed.files);
        const {file, originalFilename, email, outputFormatValues, splitWithoutChapters, watchCode} =
            parseUploadFields(parsed);

        tempPath = file.filepath;
        const extension = detectUploadExtension(originalFilename);
        if (!extension) {
            throw new PublicJobError("UNSUPPORTED_FILE_TYPE");
        }

        // Default the output format to the uploaded format (stream copy); a different choice
        // re-encodes the chapters to the requested format.
        const outputFormat =
            outputFormatValues.length === 1
                ? outputFormatSchema.parse(outputFormatValues[0])
                : extension;

        const fileSize = file.size;
        uploadMetadataSchema.parse({
            email,
            fileName: originalFilename,
            fileSize,
            extension,
            outputFormat,
            splitWithoutChapters
        });

        if (!tempPath) {
            throw new PublicJobError("UNSUPPORTED_FILE_TYPE", "Upload temp file was not available");
        }

        const storedUpload = await createJobStorage(
            config.storageRoot,
            tempPath,
            originalFilename,
            internalId
        );
        storedInternalId = storedUpload.internalId;

        tempPath = null;
        tempPaths = [];
        if (!checkJobCreationLimit(clientIp, config.perIpJobLimit, 60 * 60 * 1000)) {
            await cleanupJobFiles(config.storageRoot, storedUpload.internalId);
            if (reservationOwnerId) {
                jobs.releaseStorageReservation(reservationOwnerId, new Date().toISOString());
            }
            throw createError({
                statusCode: 429,
                statusMessage: "Job rate limit exceeded",
                data: {
                    error: {
                        code: "JOB_RATE_LIMIT_EXCEEDED",
                        message: "Too many jobs were created from this network."
                    }
                }
            });
        }

        const publicJobId = createPublicId();
        const jobAccessToken = createBrowserJobAccessToken();
        const createdAt = new Date().toISOString();
        // One transaction: a refused insert un-claims the watch code, and a refused code (thrown as a
        // PublicJobError) creates no job. Either way the catch below runs the usual abort path.
        database.transaction(() => {
            const watchDeviceId = watchCode
                ? watch.claimLinkCodeForUpload(watchCode, new Date(), startedAt).id
                : null;
            const created = jobs.createJobIfCapacity(
                {
                    publicJobId,
                    internalId: storedUpload.internalId,
                    kind: "split",
                    displayFilename: storedUpload.displayFilename,
                    sourceFormat: storedUpload.sourceFormat,
                    outputFormat,
                    fileSize: storedUpload.fileSize,
                    email,
                    sourcePath: storedUpload.sourcePath,
                    createdAt,
                    browserJobAccessTokenHash: hashBrowserJobAccessToken(jobAccessToken),
                    splitWithoutChapters,
                    watchDeviceId
                },
                config.maxQueuedJobs
            );
            if (!created) {
                throw createError({
                    statusCode: 503,
                    statusMessage: "Queue capacity exceeded",
                    data: {
                        error: {
                            code: "QUEUE_CAPACITY_EXCEEDED",
                            message: "The processing queue is full. Please try again later."
                        }
                    }
                });
            }
        })();
        setResponseStatus(event, 202);

        return {
            jobId: publicJobId,
            status: "queued",
            createdAt,
            jobAccessToken
        };
    } catch (error) {
        for (const path of tempPath ? [...tempPaths, tempPath] : tempPaths) {
            await rm(path, {force: true});
        }
        if (storedInternalId) {
            await cleanupJobFiles(config.storageRoot, storedInternalId);
        }
        if (reservationOwnerId) {
            jobs.releaseStorageReservation(reservationOwnerId, new Date().toISOString());
        }

        if (error instanceof PublicJobError) {
            const statusCode =
                error.code === "FILE_TOO_LARGE"
                    ? 413
                    : error.code === "STORAGE_CAPACITY_EXCEEDED"
                      ? 503
                      : error.code === "WATCH_CODE_INVALID"
                        ? 400
                        : error.code === "WATCH_LIBRARY_FULL"
                          ? 409
                          : 415;

            throw createError({
                statusCode,
                statusMessage: error.code,
                data: {error: {code: error.code, message: error.publicMessage}}
            });
        }

        if (error instanceof z.ZodError) {
            throw createError({
                statusCode: 400,
                statusMessage: "Invalid upload",
                data: {error: {code: "INVALID_UPLOAD", message: "The upload fields are invalid."}}
            });
        }

        // Client-side failures (a malformed body, a cancelled upload, one of the upload bounds
        // firing) get a 4xx instead of escaping as an unhandled 500. Anything unrecognized still
        // falls through, so genuine server faults stay visible as 500s.
        const fault = classifyUploadRequestError(error);

        if (fault) {
            throw createError({
                statusCode: fault.statusCode,
                statusMessage: fault.statusMessage,
                data: {error: {code: fault.code, message: fault.message}}
            });
        }

        throw error;
    } finally {
        releaseUploadSlot();
    }
});
