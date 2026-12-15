import {createBackendContext} from "../../../../utils/backend/context";
import {requireWatchDevice} from "../../../../utils/backend/watch-auth";

/**
 * POST /api/watch/books/:bookId/remove drops the book from the watch's library and purges its files
 * if they are still held. Idempotent; another watch's book is a 404.
 */
export default defineEventHandler(async (event) => {
    const {watch} = await createBackendContext();
    const device = requireWatchDevice(event, watch);
    const result = await watch.removeBook(device, getRouterParam(event, "book-id") || "");

    if (!result) {
        throw createError({statusCode: 404, statusMessage: "Not found"});
    }

    return result;
});
