import {createBackendContext} from "../../../../utils/backend/context";
import {sendFileStream} from "../../../../utils/backend/http";
import {requireWatchDevice} from "../../../../utils/backend/watch-auth";

/**
 * GET /api/watch/chapters/:chapterId/audio streams one pre-built MP3 with its exact
 * Content-Length: Garmin needs an audio type and a known size, and cannot follow a redirect or
 * resume. Limited per watch, not by the per-IP download limit.
 *
 * shortcut: GET only, so HEAD answers 404 like on every GET-only route here; add audio.head.ts if Garmin firmware is seen probing with HEAD.
 */
export default defineEventHandler(async (event) => {
    const {watch} = await createBackendContext();
    const device = requireWatchDevice(event, watch);
    const audio = await watch.openChapterAudio(device, getRouterParam(event, "chapter-id") || "");

    if (audio === "rate-limited") {
        throw createError({statusCode: 429, statusMessage: "Too many requests"});
    }
    if (!audio) {
        throw createError({statusCode: 404, statusMessage: "Not found"});
    }

    setHeader(event, "Content-Type", "audio/mpeg");
    setHeader(event, "Content-Length", audio.size);

    return sendFileStream(event, audio.path);
});
