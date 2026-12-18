import {Buffer} from "node:buffer";
import {describe, expect, it, vi} from "vitest";

import {PublicJobError} from "../../server/utils/backend/errors";

import {validateChapters} from "../../server/utils/backend/media";
import {
    buildChapterFilenames,
    cleanChapterTitle,
    sanitizeChapterTitle,
    sanitizeDisplayFilename,
    truncateText
} from "../../server/utils/backend/paths";

import {registerBackendTestHooks} from "./helpers";

vi.mock("mailgun.js", async () => (await import("./mailgun-mock")).mailgunModuleMock());

registerBackendTestHooks();

describe("chapter metadata", () => {
    it("accepts ordered valid chapter ranges", () => {
        expect(() =>
            validateChapters(
                [
                    {title: "One", start: 0, end: 10},
                    {title: "Two", start: 10, end: 20}
                ],
                20
            )
        ).not.toThrow();
    });

    it("rejects invalid chapter ranges", () => {
        expect(() =>
            validateChapters(
                [
                    {title: "Bad", start: 5, end: 4},
                    {title: "Later", start: 4, end: 8}
                ],
                10
            )
        ).toThrow(PublicJobError);
    });

    it("rejects overlapping chapter ranges", () => {
        expect(() =>
            validateChapters(
                [
                    {title: "One", start: 0, end: 10},
                    {title: "Two", start: 9, end: 20}
                ],
                20
            )
        ).toThrow(PublicJobError);
    });
});

describe("chapter titles and file names", () => {
    it("cuts text between characters, never inside one", () => {
        // A surrogate pair, a family joined by zero-width joiners, and a letter with a combining accent.
        const family = "👨‍👩‍👧";
        expect(truncateText("ab😀", 3)).toBe("ab");
        expect(truncateText(`ab${family}`, 4)).toBe("ab");
        expect(truncateText("abe\u0301", 3)).toBe("ab");
        expect(truncateText("ab😀", 4)).toBe("ab😀");
        expect(truncateText("章章章", 10, 7)).toBe("章章");
        expect(truncateText("ab  cd", 3)).toBe("ab");
        expect(truncateText("😀", 1)).toBe("");
    });

    it("keeps a title's punctuation for the tag and drops it only from the file name", () => {
        const title = 'Part 1:\tWho?\u0000 <Me> / "You"';

        expect(cleanChapterTitle(title)).toBe('Part 1: Who? <Me> / "You"');
        expect(cleanChapterTitle(` ${"a".repeat(89)}😀`)).toBe("a".repeat(89));
        expect(cleanChapterTitle(null)).toBe("");
        expect(sanitizeChapterTitle(title, "Chapter 01")).toBe("Part 1 Who Me You");
    });

    it("names a chapter after its place when its title starts with a character too long to keep", () => {
        // One letter under 100 accents is a single character of 101 units and 201 bytes.
        const title = `Z${"\u0301".repeat(100)} Chapter One`;

        expect(cleanChapterTitle(title)).toBe("");
        expect(sanitizeChapterTitle(title, "Chapter 01")).toBe("Chapter 01");
        expect(buildChapterFilenames([title], "mp3")).toEqual(["01 - Chapter 01.mp3"]);
        expect(sanitizeDisplayFilename(`${title}.mp3`)).toBe("audiobook");
    });

    it("keeps every generated file name well formed and within 255 bytes", () => {
        const titles = Array.from({length: 300}, () => "章".repeat(90));
        const names = [
            ...buildChapterFilenames(titles, "mp3"),
            ...buildChapterFilenames([`${"a".repeat(89)}😀😀`], "m4b"),
            `${sanitizeDisplayFilename(`${"章".repeat(119)}😀.m4b`)}.zip`
        ];

        expect(new Set(names).size).toBe(names.length);
        for (const name of names) {
            expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255);
            expect(name.isWellFormed()).toBe(true);
        }
    });
});
