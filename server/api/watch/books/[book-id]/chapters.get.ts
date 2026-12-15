import {createBackendContext} from "../../../../utils/backend/context";
import {readWatchPage, requireWatchDevice} from "../../../../utils/backend/watch-auth";

/**
 * GET /api/watch/books/:bookId/chapters?page= lists one book's files. Another watch's book is a
 * 404, never a 403, so book ids cannot be probed.
 */
export default defineEventHandler(async (event) => {
    const {watch} = await createBackendContext();
    const device = requireWatchDevice(event, watch);
    const chapters = watch.listChapters(
        device,
        getRouterParam(event, "book-id") || "",
        readWatchPage(event)
    );

    if (!chapters) {
        throw createError({statusCode: 404, statusMessage: "Not found"});
    }

    return chapters;
});
