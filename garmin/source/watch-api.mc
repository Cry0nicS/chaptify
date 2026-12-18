import Toybox.Communications;
import Toybox.Lang;
import Toybox.Media;
import Toybox.System;
import Toybox.Time;
import Toybox.Time.Gregorian;

// The server's /api/watch endpoints, and the parsing of their responses.
module WatchApi {
    // The bearer token in Application.Storage.
    const TOKEN_KEY = "token";

    typedef Body as Dictionary or String or Null;
    typedef Callback as Method(responseCode as Number, data as Body) as Void;
    typedef LinkCode as {:code as String, :expiresAt as Moment};
    typedef Page as {:items as Array, :next as Number?};

    function register(callback as Callback) as Void {
        post("/api/watch/devices", null, callback);
    }

    function issueLinkCode(token as String, callback as Callback) as Void {
        post("/api/watch/link-codes", token, callback);
    }

    function revoke(token as String, callback as Callback) as Void {
        post("/api/watch/devices/revoke", token, callback);
    }

    function removeBook(token as String, bookId as String, callback as Callback) as Void {
        post("/api/watch/books/" + bookId + "/remove", token, callback);
    }

    function post(path as String, token as String?, callback as Callback) as Void {
        send(path, {}, Communications.HTTP_REQUEST_METHOD_POST, token, callback);
    }

    // One page of a paginated GET route; `page` is the previous page's `next` cursor, sent back
    // unchanged, or 0 for the first.
    function getPage(
        path as String,
        page as Number,
        token as String,
        callback as Callback
    ) as Void {
        send(path, {"page" => page}, Communications.HTTP_REQUEST_METHOD_GET, token, callback);
    }

    // The most chapter ids one acknowledgement carries (the server takes up to 1,000 and adds
    // partial acknowledgements up).
    const ACK_BATCH = 100;

    // The chapter ids of the acknowledgement that starts at `from`.
    function batch(chapterIds as Array<String>, from as Number) as Array<String> {
        var to = from + ACK_BATCH;

        return chapterIds.slice(from, to < chapterIds.size() ? to : chapterIds.size());
    }

    function acknowledge(
        token as String,
        bookId as String,
        chapterIds as Array<String>,
        callback as Callback
    ) as Void {
        send(
            "/api/watch/books/" + bookId + "/synced",
            {"chapterIds" => chapterIds},
            Communications.HTTP_REQUEST_METHOD_POST,
            token,
            callback
        );
    }

    // Downloads one chapter file into the media cache; the callback gets a Media.ContentRef.
    function downloadAudio(
        token as String,
        chapterId as String,
        callback as Method(responseCode as Number, data as Communications.ContentType?) as Void,
        progress as Method(bytes as Number, size as Number?) as Void
    ) as Void {
        Communications.makeWebRequest(
            Config.BASE_URL + "/api/watch/chapters/" + chapterId + "/audio",
            null,
            {
                :method => Communications.HTTP_REQUEST_METHOD_GET,
                :headers => {"Authorization" => "Bearer " + token},
                :responseType => Communications.HTTP_RESPONSE_CONTENT_TYPE_AUDIO,
                :mediaEncoding => Media.ENCODING_MP3,
                :fileDownloadProgressCallback => progress
            },
            callback
        );
    }

    function send(
        path as String,
        params as Dictionary<Object, Object>,
        method as Communications.HttpRequestMethod,
        token as String?,
        callback as Callback
    ) as Void {
        var headers = {"Content-Type" => Communications.REQUEST_CONTENT_TYPE_JSON};

        if (token != null) {
            headers["Authorization"] = "Bearer " + token;
        }

        Communications.makeWebRequest(
            Config.BASE_URL + path,
            params,
            {
                :method => method,
                :headers => headers,
                :responseType => Communications.HTTP_RESPONSE_CONTENT_TYPE_JSON
            },
            callback
        );
    }

    // The bearer token from a POST /api/watch/devices response, or null.
    function parseToken(responseCode as Number, data as Body) as String? {
        if (responseCode != 201 || !(data instanceof Dictionary)) {
            return null;
        }

        var token = data["token"];

        return token instanceof String ? token : null;
    }

    // The code and its expiry from a POST /api/watch/link-codes response, or null.
    function parseLinkCode(responseCode as Number, data as Body) as LinkCode? {
        if (responseCode != 201 || !(data instanceof Dictionary)) {
            return null;
        }

        var code = data["code"];
        var expiresAt = data["expiresAt"];

        if (!(code instanceof String) || !(expiresAt instanceof String)) {
            return null;
        }

        var moment = parseUtc(expiresAt);

        return moment == null ? null : {:code => code, :expiresAt => moment};
    }

    // A GET /api/watch/library page: the books as the server sent them ({id, t, a, s, n}), or null
    // when any book is malformed, so a bad page can never read as a removed book.
    function parseLibraryPage(responseCode as Number, data as Body, sent as Number) as Page? {
        var page = parsePage(responseCode, data, "b", sent);

        if (page == null) {
            return null;
        }

        var books = page[:items] as Array;

        for (var i = 0; i < books.size(); i++) {
            var book = books[i];

            if (
                !(book instanceof Dictionary) ||
                !(book["id"] instanceof String) ||
                !(book["t"] instanceof String) ||
                !(book["s"] instanceof String) ||
                !(book["n"] instanceof Number)
            ) {
                return null;
            }
        }

        return page;
    }

    // A GET /api/watch/books/:bookId/chapters page: each file's id, chapter index, part index and
    // size in bytes ({id, i, p, b}, as Library.order takes them), or null. The rest of each
    // chapter is in the downloaded file's tags.
    function parseChaptersPage(responseCode as Number, data as Body, sent as Number) as Page? {
        var page = parsePage(responseCode, data, "c", sent);

        if (page == null) {
            return null;
        }

        var chapters = page[:items] as Array;

        for (var i = 0; i < chapters.size(); i++) {
            var chapter = chapters[i];

            if (
                !(chapter instanceof Dictionary) ||
                !(chapter["id"] instanceof String) ||
                !(chapter["i"] instanceof Number) ||
                !(chapter["p"] instanceof Number) ||
                !(chapter["b"] instanceof Number)
            ) {
                return null;
            }
        }

        return page;
    }

    // The items under `key` and the `next` cursor of a paginated 200 response to the request that
    // sent cursor `sent`, or null. `next` must be there: null on the last page, else a positive
    // cursor other than `sent`. A body without it, or one that would ask for the same page again,
    // is a failed read, never the end of a list that ends up deleting books.
    function parsePage(
        responseCode as Number,
        data as Body,
        key as String,
        sent as Number
    ) as Page? {
        if (responseCode != 200 || !(data instanceof Dictionary) || !data.hasKey("next")) {
            return null;
        }

        var items = data[key];
        var next = data["next"];

        if (
            !(items instanceof Array) ||
            !(next == null || (next instanceof Number && next > 0 && next != sent))
        ) {
            return null;
        }

        return {:items => items, :next => next};
    }

    // Reads the server's ISO 8601 UTC timestamps ("2026-12-15T10:20:30.000Z") to the second.
    function parseUtc(iso as String) as Moment? {
        var parts = [0, 5, 8, 11, 14, 17] as Array<Number>;

        for (var i = 0; i < parts.size(); i++) {
            var part = iso.substring(parts[i], parts[i] + (i == 0 ? 4 : 2));
            var number = part == null ? null : part.toNumber();

            if (number == null) {
                return null;
            }

            parts[i] = number;
        }

        return Gregorian.moment({
            :year => parts[0],
            :month => parts[1],
            :day => parts[2],
            :hour => parts[3],
            :minute => parts[4],
            :second => parts[5]
        });
    }

    // What to tell the user about a failed request. `oneLine` picks the short form for the system
    // sync screen, which shows a single line of about 18 characters and draws no line breaks.
    function errorMessage(responseCode as Number, oneLine as Boolean) as ResourceId {
        if (responseCode == Communications.STORAGE_FULL) {
            return oneLine ? Rez.Strings.SyncFull : Rez.Strings.ErrorFull;
        }

        // The server does not know this watch's token (any more).
        if (responseCode == 401) {
            return oneLine ? Rez.Strings.SyncUnlinked : Rez.Strings.ErrorUnlinked;
        }

        if (responseCode == 429) {
            return oneLine ? Rez.Strings.SyncBusy : Rez.Strings.ErrorBusy;
        }

        // The watch's own connection codes: no phone link (-1 to -104), a timeout, a dropped
        // connection. Other negative codes (a response it can't store or read) are not the network.
        if (
            (responseCode < 0 && responseCode > -200) ||
            responseCode == Communications.NETWORK_REQUEST_TIMED_OUT ||
            responseCode == Communications.REQUEST_CONNECTION_DROPPED
        ) {
            return oneLine ? Rez.Strings.SyncOffline : Rez.Strings.ErrorOffline;
        }

        return oneLine ? Rez.Strings.SyncFailed : Rez.Strings.ErrorServer;
    }

    // Local wall-clock time, in the watch's 12 or 24 hour setting.
    function formatTime(moment as Moment) as String {
        var info = Gregorian.info(moment, Time.FORMAT_SHORT);
        var hour = info.hour as Number;

        if (!System.getDeviceSettings().is24Hour) {
            hour = (hour + 11) % 12 + 1;
        }

        return hour + ":" + (info.min as Number).format("%02d");
    }
}
