import type {H3Event} from "h3";
import type {WatchDevice, WatchLibrary} from "./watch-library";
import {createError, getHeader} from "h3";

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
