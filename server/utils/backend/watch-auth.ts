import type {H3Event} from "h3";
import type {WatchDevice, WatchLibrary} from "./watch-library";
import {createError, getHeader, getQuery} from "h3";
import {z} from "zod";

/**
 * Resolves the `Authorization: Bearer <token>` header to a watch device, or throws a bare 401. The
 * response never says whether the token was missing, unknown or revoked.
 */
export const requireWatchDevice = (event: H3Event, watch: WatchLibrary): WatchDevice => {
    const token = /^Bearer\s+(\S+)$/i.exec(getHeader(event, "authorization") ?? "")?.[1];
    const device = watch.authenticateDevice(token);

    if (!device) {
        throw createError({statusCode: 401, statusMessage: "Unauthorized"});
    }

    return device;
};

const pageQuerySchema = z.object({page: z.coerce.number().int().min(0).max(1_000_000).default(0)});

/** The `?page=` offset of a paginated watch route (the `next` of the previous page), or a 400. */
export const readWatchPage = (event: H3Event): number => {
    const parsed = pageQuerySchema.safeParse(getQuery(event));

    if (!parsed.success) {
        throw createError({statusCode: 400, statusMessage: "Invalid page"});
    }

    return parsed.data.page;
};
