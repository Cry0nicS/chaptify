import {createBackendContext} from "../../utils/backend/context";
import {readWatchPage, requireWatchDevice} from "../../utils/backend/watch-auth";

/** GET /api/watch/library?page= lists the books linked to this watch, one small page at a time. */
export default defineEventHandler(async (event) => {
    const {watch} = await createBackendContext();
    const device = requireWatchDevice(event, watch);

    return watch.listLibrary(device, readWatchPage(event));
});
