import type {FrontendApiError} from "./api-errors";
import {WATCH_LINK_CODE_ALPHABET, WATCH_LINK_CODE_LENGTH} from "#shared/utils/constants";
import {toFrontendApiError} from "./api-errors";

/** The code as the watch shows it: upper case, without the spaces or dashes a reader adds. */
export const normalizeWatchCode = (input: string): string =>
    input.replace(/[\s\p{Pd}]/gu, "").toUpperCase();

const WATCH_CODE_PATTERN = new RegExp(`^[${WATCH_LINK_CODE_ALPHABET}]{${WATCH_LINK_CODE_LENGTH}}$`);

/** Inline message for a normalised code no watch can have shown; null when blank or well-formed. */
export const validateWatchCode = (code: string): string | null =>
    !code || WATCH_CODE_PATTERN.test(code)
        ? null
        : `A watch code has ${WATCH_LINK_CODE_LENGTH} letters and digits, and never 0, 1, I, L or O. Check the code on your watch.`;

/** A check that has not answered by then counts as no verdict, and the upload starts. */
const WATCH_CODE_CHECK_TIMEOUT_MS = 10_000;

/**
 * Asks the server, before any byte of the audiobook is sent, whether the code could be claimed
 * right now. Returns the rejection to show, or null to go ahead.
 *
 * Only a definite verdict on the code stops the upload. A rate limit (429) or a network failure
 * does not, because the server checks the code again when it creates the job.
 */
export const checkWatchCode = async (
    watchCode: string,
    post: (body: {watchCode: string}) => Promise<unknown> = (body) =>
        $fetch<unknown>("/api/watch-codes/check", {
            method: "POST",
            body,
            timeout: WATCH_CODE_CHECK_TIMEOUT_MS
        })
): Promise<FrontendApiError | null> => {
    try {
        await post({watchCode});

        return null;
    } catch (error) {
        const rejection = toFrontendApiError(error);

        return rejection.code === "WATCH_CODE_INVALID" || rejection.code === "WATCH_LIBRARY_FULL"
            ? rejection
            : null;
    }
};
