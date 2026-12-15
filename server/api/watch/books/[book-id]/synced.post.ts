import {z} from "zod";
import {createBackendContext} from "../../../../utils/backend/context";
import {requireWatchDevice} from "../../../../utils/backend/watch-auth";

/** Bounds the small JSON body read; the server-wide `requestTimeout` is off for large uploads. */
const BODY_READ_TIMEOUT_MS = 10_000;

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
    const request = event.node.req;
    const bodyTimer = setTimeout(
        () => request.destroy(new Error("Watch sync request body timed out")),
        BODY_READ_TIMEOUT_MS
    );
    let rawBody: unknown;
    try {
        rawBody = await readBody(event);
    } catch {
        rawBody = null;
    } finally {
        clearTimeout(bodyTimer);
    }

    const parsedBody = syncedBodySchema.safeParse(rawBody);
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
