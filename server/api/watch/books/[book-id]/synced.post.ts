import {z} from "zod";
import {createBackendContext} from "../../../../utils/backend/context";
import {readSmallJsonBody} from "../../../../utils/backend/http";
import {requireWatchDevice} from "../../../../utils/backend/watch-auth";

const syncedBodySchema = z.object({
    chapterIds: z.array(z.string().min(1).max(64)).max(1_000)
});

/**
 * POST /api/watch/books/:bookId/synced: the watch confirms the files it holds. Once every file is
 * confirmed the book's files are purged and the library lists it as `delivered`. Idempotent;
 * another watch's book is a 404.
 */
export default defineEventHandler(async (event) => {
    const {watch} = await createBackendContext();
    const device = requireWatchDevice(event, watch);
    const parsedBody = syncedBodySchema.safeParse(await readSmallJsonBody(event).catch(() => null));
    if (!parsedBody.success) {
        throw createError({statusCode: 400, statusMessage: "Invalid request"});
    }

    const result = await watch.acknowledgeBook(
        device,
        getRouterParam(event, "book-id") || "",
        parsedBody.data.chapterIds
    );
    if (!result) {
        throw createError({statusCode: 404, statusMessage: "Not found"});
    }

    return result;
});
