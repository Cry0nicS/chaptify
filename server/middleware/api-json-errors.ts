/**
 * Makes API errors small JSON whatever the client's `Accept` header says. Nuxt's error handler
 * renders its HTML error page for any request whose `Accept` mentions `text/html`, even under
 * `/api/`, and a watch cannot use a 16 KB HTML page in place of a status it branches on.
 *
 * The two download routes are left alone: people open those links in a browser tab, where an
 * expired link should show the site's error page.
 */
export default defineEventHandler((event) => {
    if (event.path.startsWith("/api/") && !event.path.startsWith("/api/download/")) {
        event.node.req.headers.accept = "application/json";
    }
});
