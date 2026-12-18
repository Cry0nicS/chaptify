import type {JobStatusResponse} from "#shared/utils/types";

/*
 * The words the upload form, the progress card and the result card show. A job delivers one of
 * three things: a chapter ZIP, a converted file, or a book for a Garmin watch. A watch-bound job
 * has no ZIP, no download link and no 12-hour window, so every text here that depends on the
 * delivery lives in one place where a test can read it.
 */

type JobKind = "split" | "convert";

export interface Notice {
    title: string;
    description: string;
}

const LEAVE_PAGE = "Once the upload is complete, you may leave this page.";

/** Texts of the split upload form; `forWatch` is true once a watch code is entered. */
export const uploadFormCopy = (forWatch: boolean) =>
    forWatch
        ? {
              formatHelp: "A watch gets MP3 files, so this choice does not apply.",
              emailHelp: "Chaptify emails you when the book is ready for your watch.",
              // shortcut: 7 days is the default of NUXT_WATCH_RETENTION_HOURS, read it from public runtime config once an operator changes it
              retention:
                  "Your audiobook is processed and kept until your watch has collected it, for up to 7 days, then deleted."
          }
        : {
              formatHelp:
                  "The format for the chapter files. If it differs from the uploaded audiobook, Chaptify re-encodes the audio, which takes a little longer.",
              emailHelp: "Chaptify emails the temporary download link after processing finishes.",
              retention:
                  "Your audiobook is processed, then deleted with its archive after 12 hours."
          };

/** The line under the progress bar while a job is queued or processing. */
export const progressNote = (job: JobStatusResponse, kind: JobKind): string => {
    if (job.watchBound) {
        return `${LEAVE_PAGE} Chaptify emails you when the book is ready for your watch.`;
    }

    return `${LEAVE_PAGE} ${kind === "convert" ? "The download link" : "The ZIP download link"} will be sent by email.`;
};

/** The alert under the progress card of a queued split job. */
export const queuedNotice = (job: JobStatusResponse, maskedEmail: string | null): Notice => {
    if (job.watchBound) {
        return {
            title: "Email queued",
            description: maskedEmail
                ? `Chaptify emails ${maskedEmail} when the book is ready for your watch.`
                : "Chaptify emails you when the book is ready for your watch."
        };
    }

    return {
        title: "Link queued for delivery",
        description: maskedEmail
            ? `Sending to ${maskedEmail} when the cut finishes.`
            : "The download link will be sent by email."
    };
};

export const readyNotice = (job: JobStatusResponse, kind: JobKind): Notice => {
    if (job.watchBound) {
        return {
            title: "Ready for your watch",
            description:
                "Open Chaptify on your watch and choose “Sync now”. The watch must be on Wi‑Fi."
        };
    }

    return {
        title: kind === "convert" ? "File converted" : "Audiobook processed",
        description: `Your ${kind === "convert" ? "converted file" : "chapter ZIP"} is ready. You can download it here in this tab, and the emailed temporary link will continue to work.`
    };
};

const emailTitle = (job: JobStatusResponse): string => {
    if (job.emailStatus === "sent") {
        return "Completion email sent";
    }

    return job.emailStatus === "failed" ? "Email delivery failed" : "Completion email pending";
};

/** The state of the completion email, shown on a ready job. */
export const emailNotice = (job: JobStatusResponse): Notice => {
    const title = emailTitle(job);

    if (job.watchBound) {
        if (job.emailStatus === "sent") {
            return {
                title,
                description:
                    "The email only says that the book is ready. The rest happens on the watch."
            };
        }

        return {
            title,
            description:
                job.emailStatus === "failed"
                    ? "The book is ready for your watch, but the email could not be delivered. You do not need it: sync from the watch."
                    : "The book is ready and the server is still trying to send the email."
        };
    }

    if (job.emailStatus === "sent") {
        return {title, description: "The email contains the secure download link."};
    }

    return {
        title,
        description:
            job.emailStatus === "failed"
                ? "The file was processed successfully, but the email could not be delivered. There is no resend option yet; start over with a verified address if you need a new email."
                : "The download is ready and the server is still trying to send the email."
    };
};

/** Until when a ready job is kept; `expiration` is the formatted `expiresAt`, if it parsed. */
export const retentionNote = (job: JobStatusResponse, expiration: string | null): string => {
    if (job.watchBound) {
        return expiration
            ? `The book stays on our server until your watch has collected it, or until ${expiration} at the latest. Then it is deleted.`
            : "The book is deleted from our server once your watch has collected it.";
    }

    return expiration
        ? `The download link expires ${expiration}. The file will be deleted automatically.`
        : "The file will be deleted automatically after the configured retention period.";
};

/**
 * The job's files are gone from the server (status `expired`). For a watch-bound job the status
 * does not say why: the watch collected the book, the reader deleted it, or nobody synced in time.
 * So the text only states what is known.
 */
export const goneNotice = (job: JobStatusResponse): Notice =>
    job.watchBound
        ? {
              title: "No longer on our server",
              description:
                  "The files of this book are gone from our server. A book your watch already collected stays on the watch. If the watch never got it, upload the audiobook again with a fresh code."
          }
        : {
              title: "Download expired",
              description:
                  "The generated file and email link have expired. Upload again to create a fresh download."
          };

/** Shown right after "Delete file now". */
export const deletedNotice = (job: JobStatusResponse): Notice =>
    job.watchBound
        ? {
              title: "Book deleted",
              description:
                  "The book has been removed from our servers. If your watch already collected it, it stays on the watch."
          }
        : {
              title: "File deleted",
              description: "The file and its download links have been removed from our servers."
          };
