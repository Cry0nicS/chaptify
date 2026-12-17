import {createBackendContext} from "../../utils/backend/context";
import {PublicJobError} from "../../utils/backend/errors";
import {readSmallJsonBody} from "../../utils/backend/http";
import {checkWatchCodeCheckRateLimit, getClientIp} from "../../utils/backend/rate-limits";
import {watchCodeCheckSchema} from "../../utils/backend/upload-request";

/**
 * POST /api/watch-codes/check tells the upload form whether a watch code would be accepted right
 * now, before it sends the file: 204 when it would, otherwise the error the upload would end in
 * (400 `WATCH_CODE_INVALID`, 409 `WATCH_LIBRARY_FULL`). The code is neither claimed nor changed;
 * the claim at job creation stays the real check. Every request counts against the per-IP limit,
 * which is what bounds guessing codes here.
 */
export default defineEventHandler(async (event) => {
    const {config, watch} = await createBackendContext();

    if (
        !checkWatchCodeCheckRateLimit(
            getClientIp(event, config.trustProxy),
            config.watchCodeCheckRateLimit,
            60 * 60 * 1000
        )
    ) {
        throw createError({statusCode: 429, statusMessage: "Too many requests"});
    }

    const body = watchCodeCheckSchema.safeParse(await readSmallJsonBody(event).catch(() => null));

    try {
        if (!body.success) {
            throw new PublicJobError("WATCH_CODE_INVALID");
        }

        watch.checkLinkCode(body.data.watchCode);
    } catch (error) {
        if (!(error instanceof PublicJobError)) {
            throw error;
        }

        throw createError({
            statusCode: error.code === "WATCH_LIBRARY_FULL" ? 409 : 400,
            statusMessage: error.code,
            data: {error: {code: error.code, message: error.publicMessage}}
        });
    }

    setResponseStatus(event, 204);

    return null;
});
