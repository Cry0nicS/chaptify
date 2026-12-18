<script setup lang="ts">
import type {JobStatusResponse} from "#shared/utils/types";
import {computed} from "vue";
import {guidanceForErrorCode} from "../utils/api-errors";
import {formatExpiration} from "../utils/date-format";
import {offersGarminInterest} from "../utils/garmin-interest";
import {
    deletedNotice,
    emailNotice,
    goneNotice,
    readyNotice,
    retentionNote
} from "../utils/job-copy";

const props = withDefaults(
    defineProps<{
        job: JobStatusResponse;
        kind?: "split" | "convert";
        canBrowserDownload?: boolean;
        browserDownloadError?: string | null;
        isBrowserDownloadStarting?: boolean;
        canDelete?: boolean;
        isDeleting?: boolean;
        deleted?: boolean;
        // Website switch: with watch delivery on, the "coming soon" interest checkbox is gone.
        watchDelivery?: boolean;
        garminInterest?: boolean;
    }>(),
    {kind: "split"}
);

const emit = defineEmits<{
    download: [];
    startOver: [];
    delete: [];
    garminInterest: [ticked: boolean];
}>();

const isConvert = computed(() => props.kind === "convert");
const showGarminInterest = computed(() =>
    offersGarminInterest({
        watchDelivery: Boolean(props.watchDelivery),
        kind: props.kind,
        job: props.job,
        canBrowserDownload: Boolean(props.canBrowserDownload)
    })
);
const ready = computed(() => readyNotice(props.job, props.kind));
const email = computed(() => emailNotice(props.job));
const gone = computed(() => goneNotice(props.job));
const removed = computed(() => deletedNotice(props.job));
const retention = computed(() => retentionNote(props.job, formatExpiration(props.job.expiresAt)));
const downloadLabel = computed(() => (isConvert.value ? "Download file" : "Download ZIP"));
const startOverLabel = computed(() =>
    isConvert.value ? "Convert another file" : "Process another audiobook"
);

const failedGuidance = computed(() =>
    props.job.error
        ? guidanceForErrorCode(props.job.error.code)
        : "Please start over and try again."
);
</script>

<template>
    <section class="pane space-y-4 p-6">
        <template v-if="deleted">
            <UAlert
                color="neutral"
                variant="soft"
                icon="i-lucide-trash-2"
                :title="removed.title"
                :description="removed.description" />
        </template>

        <template v-else-if="job.status === 'ready'">
            <UAlert
                color="success"
                variant="soft"
                icon="i-lucide-circle-check"
                :title="ready.title"
                :description="ready.description" />

            <div
                v-if="canBrowserDownload"
                class="flex flex-col gap-3 sm:flex-row">
                <UButton
                    v-if="!job.watchBound"
                    type="button"
                    class="action-pill"
                    size="lg"
                    icon="i-lucide-download"
                    :loading="isBrowserDownloadStarting"
                    @click="emit('download')">
                    {{ downloadLabel }}
                </UButton>

                <UButton
                    v-if="canDelete"
                    type="button"
                    size="lg"
                    color="neutral"
                    variant="subtle"
                    icon="i-lucide-trash-2"
                    :loading="isDeleting"
                    @click="emit('delete')">
                    Delete file now
                </UButton>
            </div>

            <UCheckbox
                v-if="showGarminInterest"
                :model-value="garminInterest"
                label="Send to my Garmin over Wi‑Fi (coming soon)"
                aria-describedby="garmin-interest-help"
                @update:model-value="emit('garminInterest', $event === true)">
                <template #description>
                    <span id="garmin-interest-help">
                        This doesn't exist yet. Tick it if you'd use it, so we know whether to build
                        it. Only the tick is counted; nothing about you or your watch is stored.
                    </span>
                </template>
            </UCheckbox>

            <UAlert
                v-if="browserDownloadError"
                color="warning"
                variant="soft"
                icon="i-lucide-circle-alert"
                title="Direct download unavailable"
                :description="browserDownloadError" />

            <UAlert
                :color="job.emailStatus === 'failed' ? 'warning' : 'primary'"
                variant="soft"
                :icon="job.emailStatus === 'failed' ? 'i-lucide-mail-x' : 'i-lucide-mail-check'"
                :title="email.title"
                :description="email.description" />

            <p class="text-muted text-sm">{{ retention }}</p>
        </template>

        <template v-else-if="job.status === 'failed'">
            <UAlert
                color="error"
                variant="soft"
                icon="i-lucide-circle-alert"
                :title="job.error?.message || 'Processing failed'"
                :description="failedGuidance" />
        </template>

        <template v-else>
            <UAlert
                color="neutral"
                variant="soft"
                icon="i-lucide-clock"
                :title="gone.title"
                :description="gone.description" />
        </template>

        <UButton
            type="button"
            class="action-pill"
            size="lg"
            icon="i-lucide-refresh-cw"
            @click="emit('startOver')">
            {{ startOverLabel }}
        </UButton>
    </section>
</template>
