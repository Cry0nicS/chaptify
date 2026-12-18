import {Buffer} from "node:buffer";
import {lstat, rm} from "node:fs/promises";
import {basename, join, resolve, sep} from "node:path";

const WINDOWS_RESERVED_NAMES = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const UNSAFE_FILENAME_CHARACTERS = new Set(["<", ">", ":", '"', "/", "\\", "|", "?", "*"]);

/**
 * Longest name part taken from a title or an upload's file name, in UTF-8 bytes. Linux file systems
 * stop at 255 bytes per name; the rest is left for the "NNN - " prefix, a duplicate's " (NNN)" and
 * the extension.
 */
const MAX_FILENAME_TITLE_BYTES = 200;

const MAX_CHAPTER_TITLE_LENGTH = 90;

const graphemes = new Intl.Segmenter(undefined, {granularity: "grapheme"});

/**
 * Cuts text to at most `maxLength` UTF-16 units (and `maxBytes` UTF-8 bytes) between characters as
 * a reader sees them, so the cut never leaves half an emoji or a letter without its accent. Empty
 * when not even the first character fits (a letter under a hundred accents).
 */
export const truncateText = (
    value: string,
    maxLength: number,
    maxBytes = Number.POSITIVE_INFINITY
): string => {
    let result = "";
    let bytes = 0;

    for (const {segment} of graphemes.segment(value)) {
        bytes += Buffer.byteLength(segment);
        if (result.length + segment.length > maxLength || bytes > maxBytes) {
            break;
        }

        result += segment;
    }

    return result.trimEnd();
};

/** Blanks control characters, and the characters in `unsafe` when given. */
const replaceUnsafeCharacters = (value: string, unsafe?: ReadonlySet<string>): string =>
    [...value]
        .map((character) => {
            const code = character.charCodeAt(0);

            return code < 32 || code === 127 || unsafe?.has(character) ? " " : character;
        })
        .join("");

const replaceUnsafeFilenameCharacters = (value: string): string =>
    replaceUnsafeCharacters(value, UNSAFE_FILENAME_CHARACTERS);

export const sanitizeDisplayFilename = (name: string): string => {
    const base = replaceUnsafeFilenameCharacters(basename(name || "audiobook"));
    const normalized = base
        .replace(/\s+/g, " ")
        .trim()
        .replace(/[. ]+$/g, "");

    if (!normalized || WINDOWS_RESERVED_NAMES.test(normalized)) {
        return "audiobook";
    }

    return truncateText(normalized, 120, MAX_FILENAME_TITLE_BYTES) || "audiobook";
};

/**
 * A chapter title as a person reads it, for the audio title tag and the watch: one line, no control
 * characters, punctuation kept. Empty when the chapter has no usable title.
 */
export const cleanChapterTitle = (title: string | null | undefined): string =>
    truncateText(
        replaceUnsafeCharacters(title || "")
            .replace(/\s+/g, " ")
            .trim(),
        MAX_CHAPTER_TITLE_LENGTH
    );

/** The file-name form of a chapter title: also safe on Windows and within the name length limit. */
export const sanitizeChapterTitle = (
    title: string | null | undefined,
    fallback: string
): string => {
    const value = replaceUnsafeFilenameCharacters(title || fallback);
    const normalized = value
        .replace(/\s+/g, " ")
        .trim()
        .replace(/[. ]+$/g, "");
    const safe = normalized && !WINDOWS_RESERVED_NAMES.test(normalized) ? normalized : fallback;

    return truncateText(safe, MAX_CHAPTER_TITLE_LENGTH, MAX_FILENAME_TITLE_BYTES) || fallback;
};

export const buildChapterFilenames = (
    titles: Array<string | null | undefined>,
    extension: "mp3" | "m4b"
): string[] => {
    const width = Math.max(2, String(titles.length).length);
    const seen = new Map<string, number>();

    return titles.map((title, index) => {
        const prefix = String(index + 1).padStart(width, "0");
        const baseTitle = sanitizeChapterTitle(title, `Chapter ${prefix}`);
        const duplicateCount = seen.get(baseTitle) || 0;
        seen.set(baseTitle, duplicateCount + 1);
        const dedupedTitle =
            duplicateCount > 0 ? `${baseTitle} (${duplicateCount + 1})` : baseTitle;

        return `${prefix} - ${dedupedTitle}.${extension}`;
    });
};

/**
 * Resolves a candidate path and rejects anything outside the private storage root.
 *
 * Every file operation that touches uploads, generated chapters, ZIPs, or cleanup targets should
 * pass through this guard so job-controlled names cannot escape via traversal or absolute paths.
 */
export const ensurePathInside = (root: string, candidate: string): string => {
    const resolvedRoot = resolve(root);
    const resolvedCandidate = resolve(candidate);

    if (
        resolvedCandidate !== resolvedRoot &&
        !resolvedCandidate.startsWith(`${resolvedRoot}${sep}`)
    ) {
        throw new Error("Path escapes storage root");
    }

    return resolvedCandidate;
};

export const jobDirectory = (storageRoot: string, internalId: string): string =>
    ensurePathInside(storageRoot, join(storageRoot, "jobs", internalId));

/**
 * Deletes a storage-root-contained path without following directory symlinks.
 *
 * Cleanup is intentionally idempotent: missing paths are treated as already removed, and symlinks
 * are unlinked directly rather than traversed.
 */
export const safeRemoveInside = async (storageRoot: string, target: string): Promise<void> => {
    const safeTarget = ensurePathInside(storageRoot, target);

    try {
        const stats = await lstat(safeTarget);

        if (stats.isSymbolicLink()) {
            await rm(safeTarget, {force: true});
            return;
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return;
        }

        throw error;
    }

    await rm(safeTarget, {force: true, recursive: true});
};
