import {browserDownloadRequestSchema} from "../../../../shared/utils/schemas";
import {createBackendContext} from "../../../utils/backend/context";
import {readSmallJsonBody} from "../../../utils/backend/http";
import {hashBrowserJobAccessToken} from "../../../utils/backend/ids";
import {checkDownloadRateLimit, getClientIp} from "../../../utils/backend/rate-limits";

/**
 * POST /api/jobs/:jobId/garmin-interest records the "Send to my Garmin (coming soon)" tick, the
 * demand gate for watch delivery (#41).
 *
 * Authenticated by the browser job-access token, so only the uploading session can tick. Only a
 * ready split job counts; anything else is a 404. Recording is idempotent, so repeat ticks and
 * reloads are safe. Nothing but the public job id is stored. A watch-bound job already went to a
 * watch, so its tick would skew the demand rate: a 404 too.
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
    const parsedBody = browserDownloadRequestSchema.safeParse(
        await readSmallJsonBody(event).catch(() => null)
    );
    if (!parsedBody.success) {
        throw createError({statusCode: 400, statusMessage: "Invalid request"});
    }

    const job = jobs.findReadyByBrowserAccess(
        jobId,
        hashBrowserJobAccessToken(parsedBody.data.jobAccessToken),
        new Date().toISOString()
    );
    if (!job || job.kind !== "split" || job.watchDeviceId !== null) {
        throw createError({statusCode: 404, statusMessage: "Not found"});
    }

    jobs.recordGarminInterest(job.publicJobId);

    return {status: "recorded"};
});
