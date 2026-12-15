import type Database from "better-sqlite3";
import type {BackendConfig} from "./config";
import {PublicJobError} from "./errors";
import {createPublicId, createWatchDeviceToken, createWatchLinkCode, hashWatchSecret} from "./ids";

export const WATCH_LINK_CODE_LIFETIME_MS = 10 * 60 * 1000;

/** A watch that presented a valid, unrevoked bearer token. */
export interface WatchDevice {
    id: number;
    deviceId: string;
}

const rowToDevice = (row: {id: number; public_device_id: string}): WatchDevice => ({
    id: row.id,
    deviceId: row.public_device_id
});

/**
 * The watch library service: the one seam behind every `/api/watch/*` route. Route handlers only
 * parse the request and map results to HTTP; device identity, link codes and (in later tickets)
 * the per-device book library all live here.
 */
export const createWatchLibrary = (
    database: Database.Database,
    config: Pick<BackendConfig, "watchMaxPendingBooks">
) => {
    const insertDevice = database.prepare(
        "INSERT INTO watch_devices (public_device_id, token_hash, created_at) VALUES (?, ?, ?)"
    );
    const touchDevice = database.prepare(`
        UPDATE watch_devices SET last_seen_at = ?
        WHERE token_hash = ? AND revoked_at IS NULL
        RETURNING id, public_device_id
    `);
    const revokeDeviceStatement = database.prepare(
        "UPDATE watch_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL"
    );
    const insertCode = database.prepare(
        "INSERT INTO watch_link_codes (code_hash, device_id, created_at, expires_at) VALUES (?, ?, ?, ?)"
    );
    // One statement, so two concurrent claims of the same code cannot both succeed.
    const claimCode = database.prepare(`
        UPDATE watch_link_codes SET used_at = ?
        WHERE code_hash = ?
            AND used_at IS NULL
            AND expires_at > ?
            AND device_id IN (SELECT id FROM watch_devices WHERE revoked_at IS NULL)
        RETURNING device_id
    `);
    const getDeviceById = database.prepare(
        "SELECT id, public_device_id FROM watch_devices WHERE id = ?"
    );
    // Books the watch has not acknowledged yet; acknowledging purges a book to 'expired'.
    const countPendingBooks = database.prepare(`
        SELECT COUNT(*) AS count FROM jobs
        WHERE watch_device_id = ? AND status IN ('queued', 'processing', 'ready')
    `);

    const claimLinkCode = (code: string, now: Date): WatchDevice | null => {
        const timestamp = now.toISOString();
        const claimed = claimCode.get(
            timestamp,
            hashWatchSecret(code.trim().toUpperCase()),
            timestamp
        ) as {device_id: number} | undefined;

        if (!claimed) {
            return null;
        }

        return rowToDevice(
            getDeviceById.get(claimed.device_id) as {id: number; public_device_id: string}
        );
    };

    // A thrown error rolls the claim back, so a refused upload does not burn the code.
    const claimLinkCodeForUpload = database.transaction((code: string, now: Date) => {
        const device = claimLinkCode(code, now);

        if (!device) {
            throw new PublicJobError("WATCH_CODE_INVALID");
        }

        const {count} = countPendingBooks.get(device.id) as {count: number};
        if (count >= config.watchMaxPendingBooks) {
            throw new PublicJobError("WATCH_LIBRARY_FULL");
        }

        return device;
    });

    return {
        /** Returns the raw token exactly once; only its hash is stored. */
        registerDevice(now = new Date()) {
            const deviceId = createPublicId();
            const token = createWatchDeviceToken();
            insertDevice.run(deviceId, hashWatchSecret(token), now.toISOString());

            return {deviceId, token};
        },

        /** Resolves a bearer token to its device, or null when missing, unknown or revoked. */
        authenticateDevice(token: string | null | undefined, now = new Date()): WatchDevice | null {
            if (!token) {
                return null;
            }

            const row = touchDevice.get(now.toISOString(), hashWatchSecret(token)) as
                {id: number; public_device_id: string} | undefined;

            return row ? rowToDevice(row) : null;
        },

        /**
         * A code for the watch to display and the user to type into the upload form. Only its hash
         * is stored. A collision with a stored hash fails the unique index (a 500 the watch retries)
         * rather than ever letting one code point at two devices.
         */
        issueLinkCode(device: WatchDevice, now = new Date()) {
            const code = createWatchLinkCode();
            const expiresAt = new Date(now.getTime() + WATCH_LINK_CODE_LIFETIME_MS).toISOString();
            insertCode.run(hashWatchSecret(code), device.id, now.toISOString(), expiresAt);

            return {code, expiresAt};
        },

        /**
         * Atomically marks a code used and returns its device, or null when the code is unknown,
         * already used, expired or belongs to a revoked device.
         */
        claimLinkCode(code: string, now = new Date()): WatchDevice | null {
            return claimLinkCode(code, now);
        },

        /**
         * Claims the code an upload carries, for linking the new job to its watch. Throws
         * `WATCH_CODE_INVALID` for an unusable code and `WATCH_LIBRARY_FULL` when the watch already
         * holds `watchMaxPendingBooks` unacknowledged books; either way the code stays unclaimed.
         * Call it in the same transaction as the job insert, so a failed insert un-claims it too.
         */
        claimLinkCodeForUpload(code: string, now = new Date()): WatchDevice {
            return claimLinkCodeForUpload(code, now);
        },

        /**
         * "Forget this watch": the token stops working and its unclaimed codes with it. Purging the
         * device's books arrives with the library itself.
         */
        revokeDevice(device: WatchDevice, now = new Date()) {
            revokeDeviceStatement.run(now.toISOString(), device.id);
        }
    };
};

export type WatchLibrary = ReturnType<typeof createWatchLibrary>;
