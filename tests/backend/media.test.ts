import {Buffer} from "node:buffer";
import {access, mkdir, readFile, stat, writeFile} from "node:fs/promises";
import {basename, join} from "node:path";
import {describe, expect, it, vi} from "vitest";
import {runCleanup} from "../../server/utils/backend/cleanup";

import {createJobRepository, openDatabase} from "../../server/utils/backend/database";
import {PublicJobError} from "../../server/utils/backend/errors";
import {
    createSignedDownloadToken,
    hashBrowserJobAccessToken,
    verifySignedDownloadToken
} from "../../server/utils/backend/ids";
import {
    inspectAudioFile,
    splitChapters,
    splitLongChapters,
    synthesizeSegments
} from "../../server/utils/backend/media";

import {processJob} from "../../server/utils/backend/worker";
import {
    createChapterlessAudio,
    createSyntheticAudiobook,
    listZipEntries,
    makeConfig,
    makeStorageRoot,
    probeMedia,
    registerBackendTestHooks
} from "./helpers";

vi.mock("mailgun.js", async () => (await import("./mailgun-mock")).mailgunModuleMock());

registerBackendTestHooks();

describe("synthetic ffmpeg end-to-end media", () => {
    it.each([
        // input, chosen output format, expected chapter extension, expected codec (copy or re-encode)
        ["mp3", "mp3", "mp3", "mp3"],
        ["m4b", "m4b", "m4b", "aac"],
        ["mp3", "m4b", "m4b", "aac"],
        ["m4b", "mp3", "mp3", "mp3"]
    ] as const)(
        "splits a generated %s audiobook to %s chapter outputs",
        async (inputFormat, outputFormat, outputExtension, expectedCodec) => {
            const root = await makeStorageRoot();
            const sourcePath = await createSyntheticAudiobook(root, inputFormat);
            const inspection = await inspectAudioFile(sourcePath, inputFormat);
            const chaptersDirectory = join(
                root,
                "jobs",
                `${inputFormat}-to-${outputFormat}`,
                "chapters"
            );
            const completed: Array<[number, number]> = [];

            expect(inspection.chapters).toHaveLength(2);

            const chapterPaths = await splitChapters(
                root,
                sourcePath,
                chaptersDirectory,
                inspection,
                outputFormat,
                (current, total) => completed.push([current, total])
            );

            expect(chapterPaths.map((path) => path.split(/[/\\]/).at(-1))).toEqual([
                `01 - Intro One.${outputExtension}`,
                `02 - Second Part.${outputExtension}`
            ]);
            expect(completed).toEqual([
                [1, 2],
                [2, 2]
            ]);

            for (const [index, chapterPath] of chapterPaths.entries()) {
                const probed = await probeMedia(chapterPath);
                const audioStreams = probed.streams.filter(
                    (stream) => stream.codec_type === "audio"
                );
                const nonAudioStreams = probed.streams.filter(
                    (stream) => stream.codec_type !== "audio"
                );
                const tags = probed.format.tags || {};

                expect(audioStreams).toHaveLength(1);
                expect(audioStreams[0]?.codec_name).toBe(expectedCodec);
                expect(nonAudioStreams).toHaveLength(0);
                expect(probed.chapters || []).toHaveLength(0);
                expect(Number(probed.format.duration)).toBeGreaterThan(1.5);
                expect(Number(probed.format.duration)).toBeLessThan(2.5);
                // The tag keeps the title as embedded; only the file name above is sanitised.
                expect(tags.title).toBe(index === 0 ? "Intro/One" : "Second: Part");
                expect(tags.track).toBe(`${index + 1}/2`);
            }
        }
    );

    it.each(["mp3", "m4b"] as const)(
        "splits %s chapters whose titles are cut at an emoji or are long CJK text",
        async (format) => {
            const root = await makeStorageRoot();
            const sourcePath = await createSyntheticAudiobook(root, format);
            const inspection = await inspectAudioFile(sourcePath, format);
            // 89 letters, then an emoji straddling the 90-character limit; 90 three-byte
            // characters, whose file name would pass the 255-byte limit of Linux file systems; and
            // one letter under 100 accents, a single character too long to keep, so the chapter
            // is named after its place.
            const titles = [
                `${"a".repeat(89)}😀😀 tail`,
                "章".repeat(90),
                "章".repeat(90),
                `Z${"\u0301".repeat(100)} Chapter One`
            ];
            const chapters = titles.map((title, index) => ({
                title,
                start: index,
                end: index + 1
            }));

            const chapterPaths = await splitChapters(
                root,
                sourcePath,
                join(root, "jobs", "long-titles", "chapters"),
                {...inspection, chapters},
                format,
                () => {}
            );

            const names = chapterPaths.map((path) => basename(path));
            expect(names[0]).toBe(`01 - ${"a".repeat(89)}.${format}`);
            expect(names[3]).toBe(`04 - Chapter 04.${format}`);
            expect(new Set(names).size).toBe(4);
            for (const name of names) {
                expect(Buffer.byteLength(name)).toBeLessThanOrEqual(255);
            }

            const tagged = await Promise.all(
                chapterPaths.map(async (path) => (await probeMedia(path)).format.tags?.title)
            );
            expect(tagged).toEqual([
                "a".repeat(89),
                "章".repeat(90),
                "章".repeat(90),
                "Chapter 04"
            ]);
        }
    );

    it.each(["mp3", "m4b"] as const)(
        "processes a generated %s job to a ready ZIP and removes source/intermediates",
        async (inputFormat) => {
            const storageRoot = await makeStorageRoot();
            const database = openDatabase(storageRoot);
            const jobs = createJobRepository(database);
            const sourceDirectory = join(storageRoot, "jobs", `${inputFormat}-job`, "source");
            await mkdir(sourceDirectory, {recursive: true});
            const sourcePath = join(sourceDirectory, `source.${inputFormat}`);
            const generatedPath = await createSyntheticAudiobook(storageRoot, inputFormat);
            await writeFile(sourcePath, await readFile(generatedPath));
            jobs.createJob({
                publicJobId: `${inputFormat}-public-job-id`,
                internalId: `${inputFormat}-job`,
                kind: "split",
                displayFilename: `Synthetic.${inputFormat}`,
                sourceFormat: inputFormat,
                outputFormat: inputFormat,
                fileSize: (await stat(sourcePath)).size,
                email: "reader@example.test",
                sourcePath,
                createdAt: new Date().toISOString(),
                browserJobAccessTokenHash: hashBrowserJobAccessToken("browser-token"),
                splitWithoutChapters: false
            });
            const claimed = jobs.claimQueuedJob(new Date().toISOString());

            if (!claimed) {
                throw new Error("Expected queued synthetic job to be claimed");
            }

            await processJob(makeConfig(storageRoot), jobs, claimed);

            const ready = jobs.findByInternalId(`${inputFormat}-job`);
            expect(ready?.status).toBe("ready");
            expect(ready?.outputPath).toEqual(expect.any(String));
            if (!ready?.outputPath || !ready.expiresAt) {
                throw new Error("Expected ready ZIP");
            }

            await expect(access(sourcePath)).rejects.toThrow();
            await expect(
                access(join(storageRoot, "jobs", `${inputFormat}-job`, "chapters"))
            ).rejects.toThrow();
            expect(await listZipEntries(ready.outputPath)).toEqual(
                inputFormat === "mp3"
                    ? ["01 - Intro One.mp3", "02 - Second Part.mp3"]
                    : ["01 - Intro One.m4b", "02 - Second Part.m4b"]
            );

            const history = jobs
                .listUploadHistory()
                .find((entry) => entry.publicJobId === `${inputFormat}-public-job-id`);
            expect(history?.bookTitle).toBe("Synthetic");
            expect(history?.embeddedTitle).toBe("Synthetic Book");
            expect(history?.author).toBe("Synthetic Author");
            expect(history?.chapterCount).toBe(2);
            expect(history?.durationSeconds).toBeGreaterThan(3);
            expect(history?.status).toBe("ready");
            // `processJob` delivers the completion email, which scrubs the operational address — and
            // the history row follows it in the same sweep. Asserted as a pair so the invariant, not
            // just the value, is what this test pins down.
            expect(ready?.email).toBeNull();
            expect(history?.email).toBeNull();

            const signed = createSignedDownloadToken({
                publicJobId: ready.publicJobId,
                internalId: ready.internalId,
                expiresAt: ready.expiresAt,
                signingSecret: makeConfig(storageRoot).downloadSigningSecret || ""
            });
            expect(
                verifySignedDownloadToken({
                    token: signed,
                    internalId: ready.internalId,
                    expiresAt: ready.expiresAt,
                    signingSecret: makeConfig(storageRoot).downloadSigningSecret || ""
                })
            ).toBe(true);
            expect(
                verifySignedDownloadToken({
                    token: signed,
                    internalId: "wrong-job",
                    expiresAt: ready.expiresAt,
                    signingSecret: makeConfig(storageRoot).downloadSigningSecret || ""
                })
            ).toBe(false);

            database
                .prepare("UPDATE jobs SET expires_at = ? WHERE internal_id = ?")
                .run("2026-07-11T00:00:00.000Z", ready.internalId);
            await runCleanup(makeConfig(storageRoot), jobs);
            await expect(access(ready.outputPath)).rejects.toThrow();

            const expiredHistory = jobs
                .listUploadHistory()
                .find((entry) => entry.publicJobId === `${inputFormat}-public-job-id`);
            expect(expiredHistory?.status).toBe("expired");
            // Expiry scrubs the operational address, so the history row is addressless too — the
            // whole point of the feature, asserted here against a real ffmpeg run and a real cleanup
            // pass rather than a stubbed transition.
            expect(expiredHistory?.email).toBeNull();
            // The usage history itself survives expiry intact.
            expect(expiredHistory?.bookTitle).toBe("Synthetic");
            expect(expiredHistory?.chapterCount).toBe(2);
        }
    );
});

describe("media input hardening", () => {
    it("rejects a disguised playlist upload without making an outbound request", async () => {
        const {createServer} = await import("node:http");
        let hits = 0;
        const server = createServer((_request, response) => {
            hits += 1;
            response.end("segment");
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : 0;

        try {
            const root = await makeStorageRoot();
            // A crafted "audiobook" that is really an HLS playlist pointing at an external URL.
            const sourcePath = join(root, "source.mp3");
            await writeFile(
                sourcePath,
                `#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:10,\nhttp://127.0.0.1:${port}/segment.ts\n#EXT-X-ENDLIST\n`
            );

            // ffprobe/ffmpeg run with -protocol_whitelist file, so the crafted input is rejected as
            // invalid media and can never reach the external reference.
            await expect(inspectAudioFile(sourcePath, "mp3")).rejects.toThrow(PublicJobError);
            expect(hits).toBe(0);
        } finally {
            await new Promise<void>((resolve) => {
                server.close(() => resolve());
            });
        }
    });
});

describe("fixed-length segment synthesis", () => {
    it("divides a duration into contiguous parts titled Part N", () => {
        const segments = synthesizeSegments(5400, 1800);

        expect(segments).toEqual([
            {title: "Part 1", start: 0, end: 1800},
            {title: "Part 2", start: 1800, end: 3600},
            {title: "Part 3", start: 3600, end: 5400}
        ]);
    });

    it("folds a tiny trailing part into the previous one", () => {
        // 3600 + 10s tail: the 10s remainder must merge, not become its own Part.
        const segments = synthesizeSegments(3610, 1800);

        expect(segments).toEqual([
            {title: "Part 1", start: 0, end: 1800},
            {title: "Part 2", start: 1800, end: 3610}
        ]);
    });

    it("keeps a substantial final part on its own", () => {
        const segments = synthesizeSegments(4000, 1800);

        expect(segments.map((segment) => segment.title)).toEqual(["Part 1", "Part 2", "Part 3"]);
        expect(segments.at(-1)).toEqual({title: "Part 3", start: 3600, end: 4000});
    });
});

describe("watch part planning", () => {
    it("names an untitled chapter after its own place in the book, even after a split chapter", () => {
        const parts = splitLongChapters(
            [
                {title: null, start: 0, end: 4},
                {title: null, start: 4, end: 5}
            ],
            2
        );

        expect(parts.map((part) => part.title)).toEqual([
            "Chapter 1 (part 1)",
            "Chapter 1 (part 2)",
            "Chapter 2"
        ]);
    });

    it("never cuts a long chapter's title inside a character, and keeps its punctuation", () => {
        // The emoji straddles the 78 characters kept in front of the " (part n)" suffix.
        const parts = splitLongChapters(
            [
                {title: `${"a".repeat(77)}😀 end`, start: 0, end: 3},
                {title: "Part 1: What / Why?", start: 3, end: 4},
                // One letter under 80 accents: a single character that fits a title, but not in
                // front of the suffix.
                {title: `Z${"\u0301".repeat(80)}`, start: 4, end: 7}
            ],
            1.5
        );

        expect(parts.map((part) => part.title)).toEqual([
            `${"a".repeat(77)} (part 1)`,
            `${"a".repeat(77)} (part 2)`,
            "Part 1: What / Why?",
            "Chapter 3 (part 1)",
            "Chapter 3 (part 2)"
        ]);
    });

    it("keeps a chapter exactly at the cap whole and cuts a longer one into contiguous parts", () => {
        const parts = splitLongChapters(
            [
                {title: "At the cap", start: 0, end: 3_000},
                {title: "Long", start: 3_000, end: 12_000}
            ],
            3_000
        );

        expect(parts.map(({title, start, end}) => [title, start, end])).toEqual([
            ["At the cap", 0, 3_000],
            ["Long (part 1)", 3_000, 6_000],
            ["Long (part 2)", 6_000, 9_000],
            ["Long (part 3)", 9_000, 12_000]
        ]);
    });
});

describe("no-chapters fallback (ffprobe)", () => {
    it("fails with NO_CHAPTERS_FOUND when the fallback is not enabled", async () => {
        const root = await makeStorageRoot();
        const sourcePath = await createChapterlessAudio(root, "mp3", 4);

        await expect(inspectAudioFile(sourcePath, "mp3")).rejects.toMatchObject({
            code: "NO_CHAPTERS_FOUND"
        });
    });

    it("segments a long chapterless file when the fallback is enabled", async () => {
        const root = await makeStorageRoot();
        // 5s of audio, 2s segments, 4s minimum → three parts (last 1s folds into part 2).
        const sourcePath = await createChapterlessAudio(root, "mp3", 5);

        const inspection = await inspectAudioFile(sourcePath, "mp3", {
            segmentWithoutChapters: true,
            fallbackSegmentSeconds: 2,
            minSegmentedDurationSeconds: 4
        });

        expect(inspection.segmented).toBe(true);
        expect(inspection.chapters.length).toBeGreaterThanOrEqual(2);
        expect(inspection.chapters[0]).toMatchObject({title: "Part 1", start: 0});
        expect(inspection.chapters.at(-1)?.end).toBeCloseTo(inspection.duration, 1);
    });

    it("rejects a too-short file with AUDIOBOOK_TOO_SHORT even when the fallback is enabled", async () => {
        const root = await makeStorageRoot();
        const sourcePath = await createChapterlessAudio(root, "mp3", 3);

        await expect(
            inspectAudioFile(sourcePath, "mp3", {
                segmentWithoutChapters: true,
                fallbackSegmentSeconds: 2,
                minSegmentedDurationSeconds: 3600
            })
        ).rejects.toMatchObject({code: "AUDIOBOOK_TOO_SHORT"});
    });

    it("end-to-end: a chapterless job with the flag produces segmented chapter files", async () => {
        const root = await makeStorageRoot();
        const database = openDatabase(root);
        const jobs = createJobRepository(database);
        const generated = await createChapterlessAudio(root, "mp3", 5);
        const sourcePath = join(root, "jobs", "seg-job", "source", "source.mp3");
        await mkdir(join(root, "jobs", "seg-job", "source"), {recursive: true});
        await writeFile(sourcePath, await readFile(generated));

        jobs.createJob({
            publicJobId: "seg-public-id",
            internalId: "seg-job",
            kind: "split",
            displayFilename: "Long Lecture.mp3",
            sourceFormat: "mp3",
            outputFormat: "mp3",
            fileSize: (await stat(sourcePath)).size,
            email: "reader@example.test",
            sourcePath,
            createdAt: new Date().toISOString(),
            browserJobAccessTokenHash: hashBrowserJobAccessToken("browser-token"),
            splitWithoutChapters: true
        });
        const claimed = jobs.claimQueuedJob(new Date().toISOString());

        if (!claimed) {
            throw new Error("Expected queued job to be claimed");
        }

        await processJob(
            {...makeConfig(root), fallbackSegmentSeconds: 2, minSegmentedDurationSeconds: 4},
            jobs,
            claimed
        );

        const ready = jobs.findByInternalId("seg-job");
        expect(ready?.status).toBe("ready");
        if (!ready?.outputPath) {
            throw new Error("Expected ready ZIP");
        }
        const entries = await listZipEntries(ready.outputPath);
        expect(entries.length).toBeGreaterThanOrEqual(2);
        expect(entries[0]).toMatch(/^01 - Part 1\.mp3$/);

        const history = jobs
            .listUploadHistory()
            .find((entry) => entry.publicJobId === "seg-public-id");
        expect(history?.segmented).toBe(true);
        expect(history?.chapterCount).toBe(entries.length);
    });
});
