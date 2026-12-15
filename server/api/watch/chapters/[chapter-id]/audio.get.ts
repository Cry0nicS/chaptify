import {createReadStream} from "node:fs";
import {createBackendContext} from "../../../../utils/backend/context";
import {requireWatchDevice} from "../../../../utils/backend/watch-auth";

/**
 * GET /api/watch/chapters/:chapterId/audio streams one pre-built MP3 with its exact
 * Content-Length: Garmin needs an audio type and a known size, and cannot follow a redirect or
 * resume. Limited per watch, not by the per-IP download limit.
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

    return sendStream(event, createReadStream(audio.path));
});
