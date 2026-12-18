import type {H3Event} from "h3";
import type {Buffer} from "node:buffer";
import {createReadStream} from "node:fs";

/** Largest JSON body a small route reads. The biggest real one is 1,000 chapter ids, under 70 KB. */
export const SMALL_JSON_BODY_MAX_BYTES = 128 * 1024;

/** Total time allowed to receive a small JSON body; the server-wide `requestTimeout` is off. */
const SMALL_JSON_BODY_TIMEOUT_MS = 10_000;

/**
 * Reads the JSON body of a small route. `readBody` alone buffers whatever a client sends for as
 * long as it sends it, so the connection is dropped once the body passes the size cap or the time
 * limit, and the read rejects.
 */
export const readSmallJsonBody = async (event: H3Event): Promise<unknown> => {
    const request = event.node.req;
    let receivedBytes = 0;
    const onData = (chunk: Buffer) => {
        receivedBytes += chunk.length;
        if (receivedBytes > SMALL_JSON_BODY_MAX_BYTES) {
            request.destroy(new Error("Request body too large"));
        }
    };
    const timer = setTimeout(
        () => request.destroy(new Error("Request body timed out")),
        SMALL_JSON_BODY_TIMEOUT_MS
    );
    request.on("data", onData);

    try {
        return await readBody(event);
    } finally {
        clearTimeout(timer);
        request.off("data", onData);
    }
};

/**
 * Streams a file as the response body. h3 only cleans up web streams when the client goes away, so
 * without the `close` hook every dropped download would keep its file descriptor (and the disk
 * space of a file deleted meanwhile) until the process restarts.
 */
export const sendFileStream = (event: H3Event, path: string): Promise<void> => {
    const stream = createReadStream(path);
    event.node.res.once("close", () => stream.destroy());

    return sendStream(event, stream);
};
