import {createBackendContext} from "../../../utils/backend/context";
import {checkWatchRegistrationRateLimit, getClientIp} from "../../../utils/backend/rate-limits";

/**
 * POST /api/watch/devices registers a watch. The bearer token is returned exactly once; only its
 * hash is stored.
 */
export default defineEventHandler(async (event) => {
    const {config, watch} = await createBackendContext();

    if (
        !checkWatchRegistrationRateLimit(
            getClientIp(event, config.trustProxy),
            config.watchRegistrationRateLimit,
            60 * 60 * 1000
        )
    ) {
        throw createError({statusCode: 429, statusMessage: "Too many requests"});
    }

    setResponseStatus(event, 201);

    return watch.registerDevice();
});
