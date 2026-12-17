import type {ContactTopic} from "../../../shared/utils/types";
import type {BackendConfig} from "./config";
import Mailgun from "mailgun.js";

export interface MailgunSendInput {
    to: string;
    /** Null for a watch-bound job: the watch downloads the files itself, so there is no link. */
    downloadUrl: string | null;
    expiresInHours: number;
}

export interface ContactEmailInput {
    name: string;
    replyTo: string;
    topic: ContactTopic;
    message: string;
}

const CONTACT_TOPIC_LABELS: Record<ContactTopic, string> = {
    feature: "Feature suggestion",
    bug: "Bug report",
    copyright: "Copyright or takedown",
    other: "Other"
};

const maskEmail = (email: string): string => {
    const [local, domain] = email.split("@");

    return `${local?.slice(0, 2) || "**"}***@${domain || "***"}`;
};

const withTimeout = async <T>(promise: Promise<T>, timeoutMs: number): Promise<T> => {
    let timeout: ReturnType<typeof setTimeout> | null = null;

    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timeout = setTimeout(() => {
                    reject(new Error("Mailgun request timed out"));
                }, timeoutMs);
            })
        ]);
    } finally {
        if (timeout) {
            clearTimeout(timeout);
        }
    }
};

/**
 * Creates the Mailgun adapter used by the worker after ZIP finalization.
 *
 * Delivery errors are rethrown with a masked recipient because logs must not contain full email
 * addresses, credentials, or temporary download links. The worker decides retry and status rules.
 */
export const createMailgunService = (config: BackendConfig) => {
    const isConfigured = Boolean(
        config.mailgunKey && config.mailgunDomain && config.mailgunSender && config.mailgunBaseUrl
    );
    const client = isConfigured
        ? new Mailgun(FormData).client({
              username: "api",
              key: config.mailgunKey,
              url: config.mailgunBaseUrl
          })
        : null;

    return {
        async sendCompletionEmail(input: MailgunSendInput): Promise<void> {
            if (!client || !config.mailgunSender) {
                throw new Error("Mailgun is not configured");
            }

            const {downloadUrl} = input;
            const text =
                downloadUrl === null
                    ? [
                          "Your audiobook is ready.",
                          "",
                          "Processing completed successfully. Your chapters are waiting for your watch.",
                          'To download them, open Chaptify on your watch and choose "Sync now". The watch must be on Wi-Fi.',
                          "",
                          `If the watch has not synced within ${input.expiresInHours} hours, the files will be deleted automatically.`
                      ].join("\n")
                    : [
                          "Your audiobook is ready.",
                          "",
                          "Processing completed successfully. Download your chapter archive here:",
                          downloadUrl,
                          "",
                          `This link expires in ${input.expiresInHours} hours.`,
                          "The file will be deleted automatically after expiration."
                      ].join("\n");
            const html =
                downloadUrl === null
                    ? [
                          "<p>Your audiobook is ready.</p>",
                          "<p>Processing completed successfully. Your chapters are waiting for your watch.</p>",
                          "<p>To download them, open Chaptify on your watch and choose <strong>Sync now</strong>. The watch must be on Wi-Fi.</p>",
                          `<p>If the watch has not synced within ${input.expiresInHours} hours, the files will be deleted automatically.</p>`
                      ].join("")
                    : [
                          "<p>Your audiobook is ready.</p>",
                          "<p>Processing completed successfully.</p>",
                          `<p><a href="${downloadUrl}">Download your chapter archive</a></p>`,
                          `<p>This link expires in ${input.expiresInHours} hours.</p>`,
                          "<p>The file will be deleted automatically after expiration.</p>"
                      ].join("");

            try {
                await withTimeout(
                    client.messages.create(config.mailgunDomain, {
                        from: config.mailgunSender,
                        to: input.to,
                        subject: "Your Chaptify audiobook is ready",
                        text,
                        html
                    }),
                    15_000
                );
            } catch (error) {
                throw new Error(
                    `Mailgun delivery failed for ${maskEmail(input.to)}: ${String(error)}`
                );
            }
        },

        /**
         * Sends a contact-form submission to the operator inbox (`contactRecipient`).
         *
         * The body is text-only: the message is untrusted user input and must never be rendered
         * as HTML. The sender's address appears only in Reply-To (schema-validated, so it cannot
         * smuggle header line breaks); the subject is built purely from a fixed topic label.
         */
        async sendContactEmail(input: ContactEmailInput): Promise<void> {
            if (!client || !config.mailgunSender) {
                throw new Error("Mailgun is not configured");
            }

            if (!config.contactRecipient) {
                throw new Error("Contact recipient is not configured");
            }

            const topicLabel = CONTACT_TOPIC_LABELS[input.topic];
            const text = [
                `From: ${input.name}`,
                `Email: ${input.replyTo}`,
                `Topic: ${topicLabel}`,
                "",
                input.message
            ].join("\n");

            try {
                await withTimeout(
                    client.messages.create(config.mailgunDomain, {
                        "from": config.mailgunSender,
                        "to": config.contactRecipient,
                        "h:Reply-To": input.replyTo,
                        "subject": `Chaptify contact: ${topicLabel}`,
                        text
                    }),
                    15_000
                );
            } catch (error) {
                throw new Error(
                    `Mailgun contact delivery failed from ${maskEmail(input.replyTo)}: ${String(error)}`
                );
            }
        }
    };
};
