import Toybox.Communications;
import Toybox.Lang;
import Toybox.System;
import Toybox.Time;
import Toybox.Time.Gregorian;

// The server's /api/watch endpoints, and the parsing of their responses.
module WatchApi {
    typedef Body as Dictionary or String or Null;
    typedef Callback as Method(responseCode as Number, data as Body) as Void;
    typedef LinkCode as {:code as String, :expiresAt as Moment};

    function register(callback as Callback) as Void {
        post("/api/watch/devices", null, callback);
    }

    function issueLinkCode(token as String, callback as Callback) as Void {
        post("/api/watch/link-codes", token, callback);
    }

    function revoke(token as String, callback as Callback) as Void {
        post("/api/watch/devices/revoke", token, callback);
    }

    function post(path as String, token as String?, callback as Callback) as Void {
        var headers = {"Content-Type" => Communications.REQUEST_CONTENT_TYPE_JSON};

        if (token != null) {
            headers["Authorization"] = "Bearer " + token;
        }

        Communications.makeWebRequest(
            Config.BASE_URL + path,
            {},
            {
                :method => Communications.HTTP_REQUEST_METHOD_POST,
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

    function errorMessage(responseCode as Number) as ResourceId {
        if (responseCode < 0) {
            return Rez.Strings.ErrorOffline;
        }

        return responseCode == 429 ? Rez.Strings.ErrorBusy : Rez.Strings.ErrorServer;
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
