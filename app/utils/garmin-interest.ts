import type {JobStatusResponse} from "#shared/utils/types";

const GARMIN_INTEREST_STORAGE_KEY = "chaptify.garminInterest";

/**
 * Demand gate (#41): the "coming soon" checkbox is only offered while watch delivery is switched
 * off, on a ZIP result the same tab can still act on. With delivery on, the upload form has the
 * watch code field instead; the two never show together.
 */
export const offersGarminInterest = (options: {
    watchDelivery: boolean;
    kind: "split" | "convert";
    job: JobStatusResponse;
    canBrowserDownload: boolean;
}): boolean =>
    !options.watchDelivery &&
    options.kind === "split" &&
    !options.job.watchBound &&
    options.canBrowserDownload;

/** Whether this tab already ticked the checkbox for the job, so a reload shows the tick again. */
export const hasGarminInterest = (storage: Storage | undefined, jobId: string): boolean =>
    storage?.getItem(GARMIN_INTEREST_STORAGE_KEY) === jobId;

export const rememberGarminInterest = (
    storage: Storage | undefined,
    jobId: string,
    ticked: boolean
) => {
    if (ticked) {
        storage?.setItem(GARMIN_INTEREST_STORAGE_KEY, jobId);
    } else {
        storage?.removeItem(GARMIN_INTEREST_STORAGE_KEY);
    }
};
