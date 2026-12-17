import {browserDownloadRequestSchema} from "../../../../shared/utils/schemas";
import {purgeJob} from "../../../utils/backend/cleanup";
import {createBackendContext} from "../../../utils/backend/context";
import {readSmallJsonBody} from "../../../utils/backend/http";
import {hashBrowserJobAccessToken} from "../../../utils/backend/ids";
import {checkDownloadRateLimit, getClientIp} from "../../../utils/backend/rate-limits";

/**
 * POST /api/jobs/:jobId/delete purges a ready job's artifact immediately, on the user's request.
 *
 * Authenticated by the same browser job-access token used to create a download grant, so only the
 * uploading session can delete. It forces the job to `expired` (revoking the emailed link and any
 * browser grants), removes the files from disk, and releases the storage reservation — the same end
 * state as the 12h auto-expiry, triggered on demand. Job-type-agnostic: it serves both split and
 * convert jobs. Only ready jobs are deletable, so a repeat call after deletion is a 404.
 */
export default defineEventHandler(async (event) => {
    const {config, jobs} = await createBackendContext();
    if (
        !checkDownloadRateLimit(
            getClientIp(event, config.trustProxy),
            config.downloadRateLimit,
            60 * 1000
        )
    ) {
        throw createError({statusCode: 429, statusMessage: "Too many requests"});
    }

    const jobId = getRouterParam(event, "job-id") || "";
    // An unreadable body fails the schema like any other invalid one.
    const parsedBody = browserDownloadRequestSchema.safeParse(
        await readSmallJsonBody(event).catch(() => null)
    );
    if (!parsedBody.success) {
        throw createError({
            statusCode: 400,
            statusMessage: "Invalid delete request",
            data: {
                error: {
                    code: "INVALID_BROWSER_ACCESS_TOKEN",
                    message: "The browser credential is invalid."
                }
            }
        });
    }

    const job = jobs.findReadyByBrowserAccess(
        jobId,
        hashBrowserJobAccessToken(parsedBody.data.jobAccessToken),
        new Date().toISOString()
    );
    if (!job) {
        throw createError({statusCode: 404, statusMessage: "Not found"});
    }

    await purgeJob(config.storageRoot, jobs, job, new Date().toISOString());

    return {status: "deleted"};
});
