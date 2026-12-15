import {createBackendContext} from "../../../utils/backend/context";
import {requireWatchDevice} from "../../../utils/backend/watch-auth";

/** POST /api/watch/devices/revoke is "Forget this watch": the bearer token stops working. */
export default defineEventHandler(async (event) => {
    const {watch} = await createBackendContext();
    watch.revokeDevice(requireWatchDevice(event, watch));

    return {status: "revoked"};
});
