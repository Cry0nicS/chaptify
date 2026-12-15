import {createBackendContext} from "../../utils/backend/context";
import {checkWatchLinkCodeRateLimit} from "../../utils/backend/rate-limits";
import {requireWatchDevice} from "../../utils/backend/watch-auth";

/** POST /api/watch/link-codes issues a single-use code for the watch to show. */
export default defineEventHandler(async (event) => {
    const {config, watch} = await createBackendContext();
    const device = requireWatchDevice(event, watch);

    if (
        !checkWatchLinkCodeRateLimit(device.deviceId, config.watchLinkCodeRateLimit, 60 * 60 * 1000)
    ) {
        throw createError({statusCode: 429, statusMessage: "Too many requests"});
    }

    setResponseStatus(event, 201);

    return watch.issueLinkCode(device);
});
