export default defineNuxtConfig({
    compatibilityDate: "2025-01-15",

    eslint: {
        config: {
            standalone: false // <--- Required for Antfu ESLint config.
        }
    },

    modules: ["@nuxt/eslint", "@nuxt/ui"],

    // The server runs on Node 24 only; raise the Nitro esbuild target above es2019 so modern
    // syntax such as BigInt literals (used in IPv6 CIDR matching) is supported without warnings.
    nitro: {
        esbuild: {
            options: {
                target: "es2022"
            }
        }
    },

    devtools: {
        enabled: true
    },

    css: ["~/assets/css/main.css"],

    // Icons live here rather than in app.vue so the error page, which replaces app.vue, keeps them.
    // Every file is the same mark as app/components/app-logo.vue.
    app: {
        head: {
            link: [
                {rel: "icon", href: "/favicon.ico", sizes: "48x48"},
                {rel: "icon", href: "/favicon.svg", type: "image/svg+xml"},
                {rel: "apple-touch-icon", href: "/apple-touch-icon.png"},
                {rel: "manifest", href: "/site.webmanifest"}
            ]
        }
    },

    runtimeConfig: {
        // Public absolute origin used in emailed download links (NUXT_SITE_URL). Distinct from
        // Nuxt's reserved NUXT_APP_BASE_URL, which is a route path prefix and stays untouched.
        siteUrl: "http://localhost:3000",
        storageRoot: "",
        maxUploadBytes: "1610612736",
        maxQueuedJobs: "10",
        maxConcurrentUploads: "2",
        uploadIdleTimeoutSeconds: "30",
        uploadMaxSeconds: "7200",
        uploadMinBytesPerSecond: "16384",
        trustProxy: "",
        perIpUploadLimit: "5",
        perIpJobLimit: "5",
        downloadRateLimit: "30",
        storageReservationMultiplier: "4",
        storageReservationSafetyBytes: "268435456",
        storageReservationTtlMinutes: "120",
        orphanJobDirectoryMinAgeMinutes: "30",
        cleanupIntervalSeconds: "300",
        browserDownloadGrantLifetimeSeconds: "60",
        browserDownloadGrantUsedGraceSeconds: "300",
        workerConcurrency: "1",
        jobRetentionHours: "12",
        maxAudiobookDurationSeconds: "108000",
        maxChapters: "300",
        fallbackSegmentSeconds: "1800",
        minSegmentedDurationSeconds: "3600",
        jobProcessingTimeoutSeconds: "14400",
        ffprobeTimeoutSeconds: "30",
        ffmpegChapterTimeoutSeconds: "1200",
        emailRetryAttempts: "3",
        downloadSigningSecret: process.env.NUXT_DOWNLOAD_SIGNING_SECRET || "",
        emailRetryBaseDelaySeconds: "60",
        emailRetryMaxDelaySeconds: "3600",
        mailgunBaseUrl: process.env.NUXT_MAILGUN_BASE_URL || "",
        mailgunDomain: process.env.NUXT_MAILGUN_DOMAIN || "",
        mailgunKey: process.env.NUXT_MAILGUN_KEY || "",
        mailgunSender: process.env.NUXT_MAILGUN_SENDER || "",
        contactRecipient: process.env.NUXT_CONTACT_RECIPIENT || "",
        contactRateLimit: "5",
        watchRegistrationRateLimit: "10",
        watchLinkCodeRateLimit: "10",
        watchCodeCheckRateLimit: "20",
        watchAudioRateLimit: "1000",
        watchMaxPendingBooks: "2",
        watchRetentionHours: "168",
        watchMaxPartSeconds: "3600",

        public: {
            // Cloudflare Web Analytics beacon token (NUXT_PUBLIC_CLOUDFLARE_BEACON_TOKEN). The
            // token is public by design (it ends up in the page HTML). Blank = beacon not loaded.
            cloudflareBeaconToken: "",
            // NUXT_PUBLIC_WATCH_DELIVERY. Off: the result page asks whether people want Garmin
            // delivery ("coming soon"). On: the upload form takes a watch code instead.
            watchDelivery: false
        }
    },

    // Follow the visitor's system theme; when the browser reports no preference, start in light.
    colorMode: {
        fallback: "light",
        preference: "system"
    },

    ui: {
        colorMode: true
    },

    typescript: {
        strict: true,
        typeCheck: true
    }
});
