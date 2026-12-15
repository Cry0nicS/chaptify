import Toybox.Lang;
import Toybox.Test;
import Toybox.Time;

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
    // Negative codes are the watch's own: no phone link, timeouts, no network.
    Test.assertEqual(Rez.Strings.ErrorOffline, WatchApi.errorMessage(-104));
    Test.assertEqual(Rez.Strings.ErrorOffline, WatchApi.errorMessage(-300));
    Test.assertEqual(Rez.Strings.ErrorBusy, WatchApi.errorMessage(429));
    Test.assertEqual(Rez.Strings.ErrorServer, WatchApi.errorMessage(500));
    return true;
}

(:test)
function parseLibraryPageReadsBooksAndTheNextOffset(logger as Logger) as Boolean {
    var page =
        WatchApi.parseLibraryPage(200, {
            "b" => [
                {"id" => "job_1", "t" => "Dune", "a" => "Frank Herbert", "s" => "ready", "n" => 12},
                {"id" => "job_2", "t" => "Emma", "a" => null, "s" => "preparing", "n" => 0}
            ],
            "next" => 2
        }) as WatchApi.Page;

    var books = page[:items] as Array<Dictionary>;
    Test.assertEqual(2, books.size());
    Test.assertEqual("job_1", books[0]["id"] as String);
    Test.assertEqual(12, books[0]["n"] as Number);
    Test.assertEqual("preparing", books[1]["s"] as String);
    Test.assertEqual(2, page[:next]);
    return true;
}

(:test)
function parseLibraryPageRejectsFailuresAndMalformedBooks(logger as Logger) as Boolean {
    var good = {"id" => "job_1", "t" => "Dune", "a" => null, "s" => "ready", "n" => 3};

    Test.assert(WatchApi.parseLibraryPage(401, {"statusCode" => 401}) == null);
    Test.assert(WatchApi.parseLibraryPage(-104, null) == null);
    Test.assert(WatchApi.parseLibraryPage(200, "<html>captive portal</html>") == null);
    Test.assert(WatchApi.parseLibraryPage(200, {"b" => [good], "next" => "2"}) == null);
    // One bad book fails the whole page: skipping it would delete that book from the watch.
    var bad = {"b" => [good, {"id" => "job_2"}], "next" => null};
    Test.assert(WatchApi.parseLibraryPage(200, bad) == null);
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
        }) as WatchApi.Page;

    var chapters = page[:items] as Array<Dictionary>;
    Test.assertEqual(2, chapters.size());
    Test.assertEqual("ch_b", chapters[1]["id"] as String);
    Test.assertEqual(1, chapters[1]["i"] as Number);
    Test.assertEqual(0, chapters[1]["p"] as Number);
    Test.assert(page[:next] == null);
    Test.assert(WatchApi.parseChaptersPage(200, {"c" => [{"i" => 0}], "next" => null}) == null);
    // Without its part index a file can't be put in order.
    Test.assert(
        WatchApi.parseChaptersPage(200, {"c" => [{"id" => "ch_a", "i" => 0}], "next" => null}) ==
            null
    );
    Test.assert(WatchApi.parseChaptersPage(404, {"statusCode" => 404}) == null);
    return true;
}
