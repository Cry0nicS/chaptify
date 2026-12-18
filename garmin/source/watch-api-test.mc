import Toybox.Lang;
import Toybox.Test;
import Toybox.Time;
import Toybox.WatchUi;

(:test)
function parseTokenReadsARegistration(logger as Logger) as Boolean {
    var token = WatchApi.parseToken(201, {"deviceId" => "dev_1", "token" => "secret-token"});
    Test.assertEqual("secret-token", token);
    return true;
}

(:test)
function parseTokenRejectsAnythingButACreatedDevice(logger as Logger) as Boolean {
    Test.assert(WatchApi.parseToken(429, {"statusCode" => 429}) == null);
    Test.assert(WatchApi.parseToken(-104, null) == null);
    Test.assert(WatchApi.parseToken(200, {"token" => "from-a-captive-portal"}) == null);
    return true;
}

(:test)
function parseLinkCodeReadsTheCodeAndItsExpiry(logger as Logger) as Boolean {
    var linkCode =
        WatchApi.parseLinkCode(201, {
            "code" => "K7MP2Q",
            "expiresAt" => "2026-12-15T10:20:30.000Z"
        }) as WatchApi.LinkCode;

    Test.assertEqual("K7MP2Q", linkCode[:code]);
    // `date -u -j -f %Y-%m-%dT%H:%M:%S 2026-12-15T10:20:30 +%s`
    Test.assertEqual(1797330030, (linkCode[:expiresAt] as Moment).value());
    return true;
}

(:test)
function parseLinkCodeRejectsErrorsAndMalformedBodies(logger as Logger) as Boolean {
    Test.assert(WatchApi.parseLinkCode(401, {"statusCode" => 401}) == null);
    Test.assert(WatchApi.parseLinkCode(-300, null) == null);
    Test.assert(WatchApi.parseLinkCode(201, {"code" => "K7MP2Q"}) == null);
    Test.assert(WatchApi.parseLinkCode(201, {"code" => "K7MP2Q", "expiresAt" => "soon"}) == null);
    return true;
}

(:test)
function errorMessageNamesTheLikelyCause(logger as Logger) as Boolean {
    // The watch's own connection codes: no phone link, a timeout, a dropped connection.
    Test.assertEqual(Rez.Strings.ErrorOffline, WatchApi.errorMessage(-104, false));
    Test.assertEqual(Rez.Strings.ErrorOffline, WatchApi.errorMessage(-300, false));
    Test.assertEqual(Rez.Strings.ErrorOffline, WatchApi.errorMessage(-1004, false));
    Test.assertEqual(Rez.Strings.ErrorBusy, WatchApi.errorMessage(429, false));
    Test.assertEqual(Rez.Strings.ErrorServer, WatchApi.errorMessage(500, false));
    // Negative, but not the network: a full watch, a file or a response it can't read.
    Test.assertEqual(Rez.Strings.ErrorFull, WatchApi.errorMessage(-1000, false));
    Test.assertEqual(Rez.Strings.ErrorServer, WatchApi.errorMessage(-1005, false));
    Test.assertEqual(Rez.Strings.ErrorServer, WatchApi.errorMessage(-402, false));
    // The server no longer knows the watch: "Add a book" registers it again.
    Test.assertEqual(Rez.Strings.ErrorUnlinked, WatchApi.errorMessage(401, false));
    return true;
}

(:test)
function syncErrorsFitTheOneLineTheSyncScreenShows(logger as Logger) as Boolean {
    var codes = [-1000, 401, 429, -104, -1004, 500, -1005];
    var messages = [
        Rez.Strings.SyncFull,
        Rez.Strings.SyncUnlinked,
        Rez.Strings.SyncBusy,
        Rez.Strings.SyncOffline,
        Rez.Strings.SyncOffline,
        Rez.Strings.SyncFailed,
        Rez.Strings.SyncFailed
    ];

    for (var i = 0; i < codes.size(); i++) {
        var message = WatchApi.errorMessage(codes[i], true);
        var line = (WatchUi.loadResource(message) as String) + " (" + codes[i] + ")";
        Test.assertEqual(messages[i], message);
        // The screen clips a longer line and draws a line break as a box.
        Test.assert(line.length() <= 18);
        Test.assert(line.find("\n") == null);
    }

    return true;
}

(:test)
function parseLibraryPageReadsBooksAndTheNextCursor(logger as Logger) as Boolean {
    var page =
        WatchApi.parseLibraryPage(200, {
            "b" => [
                {"id" => "job_1", "t" => "Dune", "a" => "Frank Herbert", "s" => "ready", "n" => 12},
                {"id" => "job_2", "t" => "Emma", "a" => null, "s" => "preparing", "n" => 0}
            ],
            "next" => 2
        }, 0) as WatchApi.Page;

    var books = page[:items] as Array<Dictionary>;
    Test.assertEqual(2, books.size());
    Test.assertEqual("job_1", books[0]["id"] as String);
    Test.assertEqual(12, books[0]["n"] as Number);
    Test.assertEqual("preparing", books[1]["s"] as String);
    Test.assertEqual(2, page[:next]);
    // An opaque cursor, sent back unchanged: it need not grow or count anything.
    var last = WatchApi.parseLibraryPage(200, {"b" => [], "next" => null}, 9000) as WatchApi.Page;
    Test.assert(last[:next] == null);
    var back = WatchApi.parseLibraryPage(200, {"b" => [], "next" => 7}, 9000) as WatchApi.Page;
    Test.assertEqual(7, back[:next]);
    return true;
}

(:test)
function parseLibraryPageRejectsFailuresAndMalformedBooks(logger as Logger) as Boolean {
    var good = {"id" => "job_1", "t" => "Dune", "a" => null, "s" => "ready", "n" => 3};

    Test.assert(WatchApi.parseLibraryPage(401, {"statusCode" => 401}, 0) == null);
    Test.assert(WatchApi.parseLibraryPage(-104, null, 0) == null);
    Test.assert(WatchApi.parseLibraryPage(200, "<html>captive portal</html>", 0) == null);
    Test.assert(WatchApi.parseLibraryPage(200, {"b" => [good], "next" => "2"}, 0) == null);
    // One bad book fails the whole page: skipping it would delete that book from the watch.
    var bad = {"b" => [good, {"id" => "job_2"}], "next" => null};
    Test.assert(WatchApi.parseLibraryPage(200, bad, 0) == null);
    return true;
}

(:test)
function parsePageRejectsABodyThatDoesNotEndOrMoveOn(logger as Logger) as Boolean {
    // Read as the end of the list, an empty page without `next` would delete every book.
    Test.assert(WatchApi.parseLibraryPage(200, {"b" => []}, 0) == null);
    Test.assert(WatchApi.parseChaptersPage(200, {"c" => []}, 0) == null);
    // The same cursor again would ask for the same page forever.
    Test.assert(WatchApi.parseLibraryPage(200, {"b" => [], "next" => 5}, 5) == null);
    Test.assert(WatchApi.parseChaptersPage(200, {"c" => [], "next" => 5}, 5) == null);
    Test.assert(WatchApi.parseLibraryPage(200, {"b" => [], "next" => 0}, 0) == null);
    Test.assert(WatchApi.parseLibraryPage(200, {"b" => [], "next" => -3}, 0) == null);
    return true;
}

(:test)
function batchSplitsAnAcknowledgementIntoHundreds(logger as Logger) as Boolean {
    var ids = new Array<String>[250];

    for (var i = 0; i < ids.size(); i++) {
        ids[i] = "ch_" + i;
    }

    var first = WatchApi.batch(ids, 0);
    var last = WatchApi.batch(ids, 200);

    Test.assertEqual(100, first.size());
    Test.assertEqual("ch_0", first[0]);
    Test.assertEqual("ch_99", first[99]);
    Test.assertEqual("ch_100", WatchApi.batch(ids, 100)[0]);
    Test.assertEqual(50, last.size());
    Test.assertEqual("ch_249", last[49]);
    Test.assertEqual(3, WatchApi.batch(["a", "b", "c"], 0).size());
    return true;
}

(:test)
function parseChaptersPageReadsEachFilesIdAndPosition(logger as Logger) as Boolean {
    var page =
        WatchApi.parseChaptersPage(200, {
            "c" => [
                {"id" => "ch_a", "i" => 0, "p" => 0, "t" => "Prologue", "d" => 61, "b" => 977000},
                {"id" => "ch_b", "i" => 1, "p" => 0, "t" => "One", "d" => 3600, "b" => 57600000}
            ],
            "next" => null
        }, 0) as WatchApi.Page;

    var chapters = page[:items] as Array<Dictionary>;
    Test.assertEqual(2, chapters.size());
    Test.assertEqual("ch_b", chapters[1]["id"] as String);
    Test.assertEqual(1, chapters[1]["i"] as Number);
    Test.assertEqual(0, chapters[1]["p"] as Number);
    Test.assert(page[:next] == null);
    Test.assert(WatchApi.parseChaptersPage(200, {"c" => [{"i" => 0}], "next" => null}, 0) == null);
    // Without its part index a file can't be put in order, and without its size not counted.
    var noPart = {"id" => "ch_a", "i" => 0, "b" => 977000};
    var noSize = {"id" => "ch_a", "i" => 0, "p" => 0};
    Test.assert(WatchApi.parseChaptersPage(200, {"c" => [noPart], "next" => null}, 0) == null);
    Test.assert(WatchApi.parseChaptersPage(200, {"c" => [noSize], "next" => null}, 0) == null);
    Test.assert(WatchApi.parseChaptersPage(404, {"statusCode" => 404}, 0) == null);
    return true;
}
