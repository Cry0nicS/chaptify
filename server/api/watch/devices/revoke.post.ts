import {createBackendContext} from "../../../utils/backend/context";
import {requireWatchDevice} from "../../../utils/backend/watch-auth";

/**
 * POST /api/watch/devices/revoke is "Forget this watch": the bearer token stops working and the
 * watch's unacknowledged books are purged.
 */
export default defineEventHandler(async (event) => {
    const {watch} = await createBackendContext();
    await watch.revokeDevice(requireWatchDevice(event, watch));

    return {status: "revoked"};
});
