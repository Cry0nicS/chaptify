export const PUBLIC_JOB_STATUSES = ["queued", "processing", "ready", "failed", "expired"] as const;

export const PUBLIC_EMAIL_STATUSES = ["pending", "sent", "failed"] as const;

export const OUTPUT_FORMATS = ["mp3", "m4b"] as const;

export const PUBLIC_PROCESSING_ERROR_CODES = [
    "UNSUPPORTED_FILE_TYPE",
    "FILE_TOO_LARGE",
    "INVALID_AUDIO_FILE",
    "NO_AUDIO_STREAM",
    "NO_CHAPTERS_FOUND",
    "AUDIOBOOK_TOO_SHORT",
    "INVALID_CHAPTER_METADATA",
    "PROCESSING_FAILED",
    "ZIP_CREATION_FAILED",
    "STORAGE_CAPACITY_EXCEEDED",
    "QUEUE_CAPACITY_EXCEEDED",
    "WATCH_CODE_INVALID",
    "WATCH_LIBRARY_FULL"
] as const;

export const DEFAULT_JOB_RETENTION_HOURS = 12;

/** No 0/O, 1/I/L: the code is read off a small watch screen and typed by hand. */
export const WATCH_LINK_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export const WATCH_LINK_CODE_LENGTH = 6;

export const CONTACT_TOPICS = ["feature", "bug", "copyright", "other"] as const;

export const CONTACT_NAME_MAX_LENGTH = 100;

export const CONTACT_MESSAGE_MIN_LENGTH = 10;

export const CONTACT_MESSAGE_MAX_LENGTH = 4000;
