import {describe, expect, it} from "vitest";
import {createWatchLibrary} from "../../server/utils/backend/watch-library";
import {createRepository, registerBackendTestHooks} from "./helpers";

registerBackendTestHooks();

const createLibrary = async () => {
    const {database} = await createRepository();

    return {database, library: createWatchLibrary(database)};
};

describe("watch library: devices", () => {
    it("registers a device whose token authenticates it", async () => {
        const {library} = await createLibrary();

        const {deviceId, token} = library.registerDevice();

        expect(token.length).toBeGreaterThanOrEqual(40);
        expect(library.authenticateDevice(token)?.deviceId).toBe(deviceId);
    });

    it("rejects a missing or unknown token", async () => {
        const {library} = await createLibrary();
        library.registerDevice();

        expect(library.authenticateDevice(undefined)).toBeNull();
        expect(library.authenticateDevice("")).toBeNull();
        expect(library.authenticateDevice("not-a-real-token")).toBeNull();
    });

    it("stops accepting a token once its device is revoked", async () => {
        const {library} = await createLibrary();
        const {token} = library.registerDevice();
        const other = library.registerDevice();

        library.revokeDevice(library.authenticateDevice(token)!);

        expect(library.authenticateDevice(token)).toBeNull();
        expect(library.authenticateDevice(other.token)?.deviceId).toBe(other.deviceId);
    });
});

describe("watch library: link codes", () => {
    const issuedAt = new Date("2026-12-15T10:00:00.000Z");

    const registerAndIssue = async () => {
        const {database, library} = await createLibrary();
        const {deviceId, token} = library.registerDevice(issuedAt);
        const device = library.authenticateDevice(token, issuedAt)!;
        const issued = library.issueLinkCode(device, issuedAt);

        return {database, library, deviceId, token, device, issued};
    };

    it("issues a short unambiguous code that expires after ten minutes", async () => {
        const {issued} = await registerAndIssue();

        expect(issued.code).toMatch(/^[A-HJKMNP-Z2-9]{6}$/);
        expect(issued.expiresAt).toBe("2026-12-15T10:10:00.000Z");
    });

    it("links a claimed code to its device exactly once", async () => {
        const {library, deviceId, issued} = await registerAndIssue();
        const claimAt = new Date("2026-12-15T10:05:00.000Z");

        expect(library.claimLinkCode(issued.code, claimAt)?.deviceId).toBe(deviceId);
        expect(library.claimLinkCode(issued.code, claimAt)).toBeNull();
    });

    it("refuses a code once it has expired", async () => {
        const {library, issued} = await registerAndIssue();

        expect(library.claimLinkCode(issued.code, new Date("2026-12-15T10:10:00.000Z"))).toBeNull();
    });

    it("refuses a code whose device was revoked", async () => {
        const {library, device, issued} = await registerAndIssue();

        library.revokeDevice(device, issuedAt);

        expect(library.claimLinkCode(issued.code, issuedAt)).toBeNull();
    });

    it("accepts the code as a person might type it", async () => {
        const {library, deviceId, issued} = await registerAndIssue();

        expect(library.claimLinkCode(` ${issued.code.toLowerCase()} `, issuedAt)?.deviceId).toBe(
            deviceId
        );
    });

    it("never stores the raw token or code", async () => {
        const {database, token, issued} = await registerAndIssue();
        const stored = JSON.stringify([
            database.prepare("SELECT * FROM watch_devices").all(),
            database.prepare("SELECT * FROM watch_link_codes").all()
        ]);

        expect(stored).not.toContain(token);
        expect(stored).not.toContain(issued.code);
    });
});
