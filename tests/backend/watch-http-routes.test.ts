import type {H3Event} from "h3";
import type {IncomingMessage, Server} from "node:http";
import type {AddressInfo} from "node:net";
import type {BackendConfig} from "../../server/utils/backend/config";
import {Buffer} from "node:buffer";
import {mkdir, open} from "node:fs/promises";
import {createServer, request as httpRequest} from "node:http";
import {createRequire} from "node:module";
import {dirname, join} from "node:path";
import {Readable} from "node:stream";
import {afterAll, beforeAll, describe, expect, it, vi} from "vitest";
import {readSmallJsonBody, SMALL_JSON_BODY_MAX_BYTES} from "../../server/utils/backend/http";
import {createWatchLibrary} from "../../server/utils/backend/watch-library";
import {createRepository, makeConfig, registerBackendTestHooks} from "./helpers";

/*
 * The watch and watch-code routes, run over real HTTP. Nitro supplies the h3 helpers to routes as
 * globals and builds against its own copy of h3, so that copy is loaded here and installed the same
 * way; only the backend context (config, database) is swapped for a per-test one.
 */
const nitroRequire = createRequire(
    createRequire(import.meta.url).resolve("nitropack/package.json")
);
const h3 = nitroRequire("h3") as typeof import("h3");

const NITRO_GLOBALS = [
    "createError",
    "defineEventHandler",
    "getHeader",
    "getQuery",
    "getRouterParam",
    "readBody",
    "sendStream",
    "setHeader",
    "setResponseStatus"
] as const;

const hoisted = vi.hoisted(() => ({
    context: null as unknown,
    openedStreams: [] as Array<{destroyed: boolean}>
}));

vi.mock("../../server/utils/backend/context", () => ({
    createBackendContext: async () => hoisted.context
}));

// Records every file stream a route opens, so a test can tell whether it was closed again.
vi.mock("node:fs", async (importOriginal) => {
    const fs = await importOriginal<typeof import("node:fs")>();

    return {
        ...fs,
        createReadStream: (...args: Parameters<typeof fs.createReadStream>) => {
            const stream = fs.createReadStream(...args);
            hoisted.openedStreams.push(stream);

            return stream;
        }
    };
});

registerBackendTestHooks();

let server: Server;
let origin: string;
let jsonErrorsMiddleware: (event: H3Event) => unknown;

beforeAll(async () => {
    for (const name of NITRO_GLOBALS) {
        vi.stubGlobal(name, h3[name]);
    }

    // Imported only now: a route calls `defineEventHandler` while its module loads.
    const router = h3.createRouter();
    router.post(
        "/api/watch/devices",
        (await import("../../server/api/watch/devices/index.post")).default
    );
    router.post(
        "/api/watch/devices/revoke",
        (await import("../../server/api/watch/devices/revoke.post")).default
    );
    router.post(
        "/api/watch/link-codes",
        (await import("../../server/api/watch/link-codes.post")).default
    );
    router.get("/api/watch/library", (await import("../../server/api/watch/library.get")).default);
    router.get(
        "/api/watch/books/:book-id/chapters",
        (await import("../../server/api/watch/books/[book-id]/chapters.get")).default
    );
    router.post(
        "/api/watch/books/:book-id/synced",
        (await import("../../server/api/watch/books/[book-id]/synced.post")).default
    );
    router.post(
        "/api/watch/books/:book-id/remove",
        (await import("../../server/api/watch/books/[book-id]/remove.post")).default
    );
    router.get(
        "/api/watch/chapters/:chapter-id/audio",
        (await import("../../server/api/watch/chapters/[chapter-id]/audio.get")).default
    );
    router.post(
        "/api/watch-codes/check",
        (await import("../../server/api/watch-codes/check.post")).default
    );
    jsonErrorsMiddleware = (await import("../../server/middleware/api-json-errors")).default;

    server = createServer(h3.toNodeListener(h3.createApp().use(router)));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
    vi.unstubAllGlobals();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
});

/** A fresh storage root and database behind the routes, with one registered watch. */
const setUp = async (overrides: Partial<BackendConfig> = {}) => {
    const {storageRoot, database, jobs} = await createRepository();
    const config = {...makeConfig(storageRoot), ...overrides};
    const watch = createWatchLibrary(database, config);
    hoisted.context = {config, database, jobs, watch};
    const {token} = watch.registerDevice();

    return {storageRoot, jobs, watch, token, device: watch.authenticateDevice(token)!};
};

const call = (
    method: "GET" | "POST",
    path: string,
    {token, json, authorization}: {token?: string; json?: unknown; authorization?: string} = {}
) =>
    fetch(`${origin}${path}`, {
        method,
        headers: {
            ...(token ? {authorization: `Bearer ${token}`} : {}),
            ...(authorization === undefined ? {} : {authorization}),
            ...(json === undefined ? {} : {"content-type": "application/json"})
        },
        body: json === undefined ? undefined : JSON.stringify(json)
    });

const checkCode = (watchCode: unknown) =>
    call("POST", "/api/watch-codes/check", {json: {watchCode}});

/** The `{code, message}` of a public error response. */
const publicError = async (response: Response) =>
    ((await response.json()) as {data?: {error?: {code: string; message: string}}}).data?.error;

/** A watch-bound job for `deviceId`: queued, or ready with one file of `fileBytes` on disk. */
const addBook = async (
    {storageRoot, jobs}: Awaited<ReturnType<typeof setUp>>,
    deviceId: number,
    fileBytes?: number
) => {
    const now = new Date();
    jobs.createJob({
        publicJobId: "book-public-id-padding",
        internalId: "book",
        kind: "split",
        displayFilename: "Book.m4b",
        sourceFormat: "m4b",
        outputFormat: "m4b",
        fileSize: 100,
        email: "reader@example.test",
        sourcePath: join(storageRoot, "jobs", "book", "source", "source.m4b"),
        createdAt: now.toISOString(),
        browserJobAccessTokenHash: "browser-token-hash",
        splitWithoutChapters: false,
        watchDeviceId: deviceId
    });
    if (fileBytes === undefined) {
        return null;
    }

    const relativePath = join("jobs", "book", "output", "01 - One.mp3");
    const path = join(storageRoot, relativePath);
    await mkdir(dirname(path), {recursive: true});
    // Sparse: the size is what matters, a download of it must still be running when it is dropped.
    const file = await open(path, "w");
    await file.truncate(fileBytes);
    await file.close();
    jobs.claimQueuedJob(now.toISOString());
    jobs.recordWatchChapters("book", deviceId, [
        {
            chapterIndex: 0,
            partIndex: 0,
            title: "One",
            durationSeconds: 10,
            sizeBytes: fileBytes,
            relativePath
        }
    ]);
    jobs.markReady(
        "book",
        dirname(path),
        null,
        now.toISOString(),
        new Date(now.getTime() + 3_600_000).toISOString()
    );

    return jobs.listWatchChapters("book")[0]!.chapterId;
};

describe("watch routes: bearer gate", () => {
    it.each([
        ["GET", "/api/watch/library"],
        ["POST", "/api/watch/link-codes"],
        ["POST", "/api/watch/devices/revoke"],
        ["GET", "/api/watch/books/some-book/chapters"],
        ["POST", "/api/watch/books/some-book/synced"],
        ["POST", "/api/watch/books/some-book/remove"],
        ["GET", "/api/watch/chapters/some-chapter/audio"]
    ] as const)("%s %s answers a bare 401 without a live device token", async (method, path) => {
        const {watch, token} = await setUp();
        const forgotten = watch.registerDevice();
        await watch.revokeDevice(watch.authenticateDevice(forgotten.token)!);
        // A body no route accepts: the token is checked before the body is even looked at.
        const json = method === "POST" ? {unexpected: true} : undefined;

        for (const authorization of [
            undefined,
            "Bearer",
            token,
            `Basic ${token}`,
            `Bearer ${token} extra`,
            "Bearer not-a-real-token",
            `Bearer ${forgotten.token}`
        ]) {
            const response = await call(method, path, {authorization, json});

            expect(response.status).toBe(401);
            expect(await response.text()).not.toMatch(/revoked|unknown|missing|expired/i);
        }

        // The token is all that was missing: with it the same request gets past the gate.
        const allowed = await call(method, path, {
            token,
            json: method === "POST" ? {chapterIds: ["some-chapter"]} : undefined
        });
        expect(allowed.status).not.toBe(401);
        expect(allowed.status).toBeLessThan(500);
    });
});

describe("watch routes: paging and limits", () => {
    it.each(["/api/watch/library", "/api/watch/books/some-book/chapters"])(
        "%s rejects a page cursor that is not a safe whole number",
        async (path) => {
            const {token} = await setUp();

            for (const page of ["abc", "-1", "1.5", "9007199254740992"]) {
                expect((await call("GET", `${path}?page=${page}`, {token})).status).toBe(400);
            }
        }
    );

    it("reads the library with no page, page 0 and a later page", async () => {
        const {token} = await setUp();

        for (const query of ["", "?page=0", "?page=7"]) {
            const response = await call("GET", `/api/watch/library${query}`, {token});

            expect(response.status).toBe(200);
            expect(await response.json()).toEqual({b: [], next: null});
        }
    });

    it("limits watch registrations per IP", async () => {
        await setUp({watchRegistrationRateLimit: 2});

        for (let attempt = 0; attempt < 2; attempt += 1) {
            const response = await call("POST", "/api/watch/devices");

            expect(response.status).toBe(201);
            expect(await response.json()).toEqual({
                deviceId: expect.any(String),
                token: expect.any(String)
            });
        }
        expect((await call("POST", "/api/watch/devices")).status).toBe(429);
    });

    it("limits link codes per watch, not across watches", async () => {
        const {watch, token} = await setUp({watchLinkCodeRateLimit: 2});
        const other = watch.registerDevice();

        for (let attempt = 0; attempt < 2; attempt += 1) {
            const response = await call("POST", "/api/watch/link-codes", {token});

            expect(response.status).toBe(201);
            expect(await response.json()).toEqual({
                code: expect.stringMatching(/^[A-HJKMNP-Z2-9]{6}$/),
                expiresAt: expect.any(String)
            });
        }
        expect((await call("POST", "/api/watch/link-codes", {token})).status).toBe(429);
        expect((await call("POST", "/api/watch/link-codes", {token: other.token})).status).toBe(
            201
        );
    });
});

describe("watch code check (POST /api/watch-codes/check)", () => {
    it("answers 204 for a usable code, as typed, and leaves it unclaimed", async () => {
        const {watch, device} = await setUp();
        const {code} = watch.issueLinkCode(device);

        for (const typed of [code, ` ${code.toLowerCase()} `]) {
            const response = await checkCode(typed);

            expect(response.status).toBe(204);
            expect(await response.text()).toBe("");
        }

        // Still claimable by the upload it was checked for, and refused once that upload used it.
        expect(watch.claimLinkCodeForUpload(code).id).toBe(device.id);
        const used = await checkCode(code);
        expect(used.status).toBe(400);
        expect(await publicError(used)).toEqual({
            code: "WATCH_CODE_INVALID",
            message: "The watch code is invalid, expired or already used."
        });
    });

    it("answers 400 for anything that is not a code a watch could show", async () => {
        await setUp();

        // A digit and a letter the alphabet leaves out, a short code, no code, and a non-string.
        for (const watchCode of ["ABC1Z4", "ABCO23", "ABC23", "", undefined, 123456, ["ABC234"]]) {
            const response = await checkCode(watchCode);

            expect(response.status).toBe(400);
            expect((await publicError(response))?.code).toBe("WATCH_CODE_INVALID");
        }

        const notJson = await fetch(`${origin}/api/watch-codes/check`, {
            method: "POST",
            headers: {"content-type": "application/json"},
            body: "{not json"
        });
        expect(notJson.status).toBe(400);
        expect((await call("POST", "/api/watch-codes/check")).status).toBe(400);
    });

    it("answers 409 while the watch holds its maximum of unsynced books", async () => {
        const context = await setUp({watchMaxPendingBooks: 1});
        await addBook(context, context.device.id);
        const {code} = context.watch.issueLinkCode(context.device);

        const response = await checkCode(code);

        expect(response.status).toBe(409);
        expect((await publicError(response))?.code).toBe("WATCH_LIBRARY_FULL");
    });

    it("counts every check against the per-IP limit, wrong codes included", async () => {
        const {watch, device} = await setUp({watchCodeCheckRateLimit: 3});
        const {code} = watch.issueLinkCode(device);

        for (const guess of ["AAAAAA", "BBBBBB", "CCCCCC"]) {
            expect((await checkCode(guess)).status).toBe(400);
        }

        // Out of guesses: even the right code is now refused, and it was not used up.
        expect((await checkCode(code)).status).toBe(429);
        expect(watch.claimLinkCodeForUpload(code).id).toBe(device.id);
    });
});

describe("small JSON bodies", () => {
    const makeEvent = (chunks: Iterable<Buffer>): H3Event => {
        const request = Readable.from(chunks) as Readable & {headers?: Record<string, string>};
        request.headers = {"transfer-encoding": "chunked"};

        return {method: "POST", node: {req: request}} as unknown as H3Event;
    };

    it("parses a body within the cap", async () => {
        const event = makeEvent([Buffer.from('{"chapterIds":'), Buffer.from('["a","b"]}')]);

        expect(await readSmallJsonBody(event)).toEqual({chapterIds: ["a", "b"]});
    });

    it("drops the connection instead of buffering a body past the cap", async () => {
        const chunk = Buffer.alloc(16 * 1024, "a");
        let produced = 0;
        const endless = (function* () {
            while (produced < 10_000) {
                produced += 1;
                yield chunk;
            }
        })();
        const event = makeEvent(endless);

        await expect(readSmallJsonBody(event)).rejects.toThrow("Request body too large");

        expect(event.node.req.destroyed).toBe(true);
        // The cap, plus what the stream had read ahead: nowhere near the 160 MB on offer.
        expect(produced * chunk.length).toBeLessThan(4 * SMALL_JSON_BODY_MAX_BYTES);
    });
});

describe("watch audio download", () => {
    it("closes the file when the watch drops the download halfway", async () => {
        const context = await setUp();
        const fileBytes = 64 * 1024 * 1024;
        const chapterId = await addBook(context, context.device.id, fileBytes);
        hoisted.openedStreams.length = 0;

        const response = await new Promise<IncomingMessage>((resolve, reject) => {
            httpRequest(
                `${origin}/api/watch/chapters/${chapterId}/audio`,
                {headers: {authorization: `Bearer ${context.token}`}},
                resolve
            )
                .on("error", reject)
                .end();
        });
        expect(response.statusCode).toBe(200);
        expect(response.headers["content-type"]).toBe("audio/mpeg");
        expect(response.headers["content-length"]).toBe(String(fileBytes));

        await new Promise((resolve) => response.once("data", resolve));
        response.destroy();

        expect(hoisted.openedStreams).toHaveLength(1);
        await vi.waitFor(() => expect(hoisted.openedStreams[0]!.destroyed).toBe(true));
    });
});

describe("api error format", () => {
    it("asks for JSON errors on API routes, except the links people open in a browser", () => {
        const acceptAfter = (path: string) => {
            const headers = {accept: "text/html,application/xhtml+xml,*/*"};
            jsonErrorsMiddleware({path, node: {req: {headers}}} as unknown as H3Event);

            return headers.accept;
        };

        expect(acceptAfter("/api/watch/chapters/nope/audio")).toBe("application/json");
        expect(acceptAfter("/api/watch-codes/check")).toBe("application/json");
        expect(acceptAfter("/api/jobs/some-job")).toBe("application/json");
        expect(acceptAfter("/api/download/some-token")).toContain("text/html");
        expect(acceptAfter("/api/download/grants/some-grant")).toContain("text/html");
        expect(acceptAfter("/about")).toContain("text/html");
    });
});
