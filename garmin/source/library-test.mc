import Toybox.Application;
import Toybox.Lang;
import Toybox.Test;

// The tests that write Storage run against the simulator's app storage, which is the developer's
// too: they put back the keys they replace and use "test_" book ids. A test that crashes puts
// nothing back.
(:test)
module TestStorage {
    const KEYS = [Library.IDS_KEY, Library.PLAYING_KEY, Library.AWAITING_KEY];

    function keep() as Array<Storage.ValueType> {
        var kept = new Array<Storage.ValueType>[KEYS.size()];

        for (var i = 0; i < KEYS.size(); i++) {
            kept[i] = Storage.getValue(KEYS[i]);
            Storage.deleteValue(KEYS[i]);
        }

        return kept;
    }

    function restore(kept as Array<Storage.ValueType>, testIds as Array<String>) as Void {
        for (var i = 0; i < testIds.size(); i++) {
            Library.drop(testIds[i]);
        }

        for (var i = 0; i < KEYS.size(); i++) {
            if (kept[i] == null) {
                Storage.deleteValue(KEYS[i]);
            } else {
                Storage.setValue(KEYS[i], kept[i]);
            }
        }
    }

    function book(status as String, files as Number, held as Array<Number>) as Library.Record {
        return {"t" => "A", "a" => null, "s" => status, "n" => files, "r" => held};
    }
}

(:test)
function removedListsLocalBooksTheLibraryNoLongerHas(logger as Logger) as Boolean {
    var listed = [{"id" => "job_2"}, {"id" => "job_3"}] as Array<Dictionary>;
    var removed = Library.removed(["job_1", "job_2", "job_4"], listed);

    Test.assertEqual(2, removed.size());
    Test.assertEqual("job_1", removed[0]);
    Test.assertEqual("job_4", removed[1]);
    Test.assertEqual(0, Library.removed([], listed).size());
    return true;
}

(:test)
function actionDownloadsAReadyBookUntilEveryFileIsHeld(logger as Logger) as Boolean {
    Test.assertEqual(:download, Library.action("ready", 12, 0));
    // An interrupted sync resumes with the files still missing.
    Test.assertEqual(:download, Library.action("ready", 12, 5));
    // Every file held but not acknowledged yet, as when the ack request failed.
    Test.assertEqual(:acknowledge, Library.action("ready", 12, 12));
    return true;
}

(:test)
function actionSkipsBooksThereIsNothingToFetchFor(logger as Logger) as Boolean {
    // Acknowledged: a second sync downloads nothing.
    Test.assertEqual(:skip, Library.action("delivered", 12, 12));
    // Acknowledged, then purged on the server: the missing files can't be fetched any more.
    Test.assertEqual(:skip, Library.action("delivered", 12, 3));
    Test.assertEqual(:skip, Library.action("preparing", 0, 0));
    Test.assertEqual(:skip, Library.action("failed", 0, 0));
    Test.assertEqual(:skip, Library.action("expired", 12, 0));
    Test.assertEqual(:skip, Library.action("ready", 0, 0));
    return true;
}

(:test)
function describeShowsWhyABookIsNotPlayableYet(logger as Logger) as Boolean {
    Test.assertEqual("On watch", Library.describe("delivered", 12, 12));
    Test.assertEqual("Ready to sync", Library.describe("ready", 12, 0));
    Test.assertEqual("5 of 12 files", Library.describe("ready", 12, 5));
    Test.assertEqual("Preparing", Library.describe("preparing", 0, 0));
    // The only way on from a failed book is a new upload.
    Test.assertEqual("Failed - upload again", Library.describe("failed", 0, 0));
    Test.assertEqual("Expired", Library.describe("expired", 12, 0));
    return true;
}

(:test)
function insertKeepsAPlanInPlaybackOrderPageByPage(logger as Logger) as Boolean {
    var plan = [[], [], [], []] as Array<Array>;
    // Two pages, the second holding a file that plays between two of the first's.
    var pages = [
        [
            {"id" => "c2p1", "i" => 2, "p" => 1, "b" => 4096},
            {"id" => "c0p0", "i" => 0, "p" => 0, "b" => 977000}
        ],
        [
            {"id" => "c2p0", "i" => 2, "p" => 0, "b" => 57600000},
            {"id" => "c1p0", "i" => 1, "p" => 0, "b" => 100}
        ]
    ];

    for (var i = 0; i < pages.size(); i++) {
        for (var j = 0; j < pages[i].size(); j++) {
            Library.insert(plan, pages[i][j] as Dictionary);
        }
    }

    var ids = plan[0] as Array<String>;
    var sizes = plan[1] as Array<Number>;

    Test.assertEqual(4, ids.size());
    Test.assertEqual("c0p0", ids[0]);
    Test.assertEqual("c1p0", ids[1]);
    Test.assertEqual("c2p0", ids[2]);
    Test.assertEqual("c2p1", ids[3]);
    // Each file's size in kB, in the same order, so sync progress follows bytes, not files.
    Test.assertEqual(955, sizes[0]);
    Test.assertEqual(1, sizes[1]);
    Test.assertEqual(56251, sizes[2]);
    Test.assertEqual(5, sizes[3]);
    return true;
}

(:test)
function reconcileDropsTheRefsOfFilesNoLongerInTheCache(logger as Logger) as Boolean {
    var cached = {1 => true, 2 => true, 4 => true} as Dictionary<Number, Boolean>;
    var ready = TestStorage.book("ready", 5, [1, 2, 3, 4]);
    var readyChanged = Library.reconcile(ready, cached);
    var delivered = TestStorage.book("delivered", 4, [1, 2, 3, 4]);
    var deliveredChanged = Library.reconcile(delivered, cached);
    var whole = TestStorage.book("ready", 2, [1, 2]);
    var wholeChanged = Library.reconcile(whole, cached);
    // The real media cache holds none of these.
    var gone = TestStorage.book("ready", 2, [2000000001, 2000000002]);
    var goneChanged = Library.reconcile(gone, Library.cachedIds());

    // File 3 was evicted: a ready book downloads it and everything after it again, so it is
    // never acknowledged, and its refs still line up with its files.
    Test.assert(readyChanged);
    Test.assertEqual(2, Library.held(ready).size());
    Test.assertEqual(:download, Library.action("ready", 5, Library.held(ready).size()));
    // A book the server no longer holds keeps every file that is still there.
    Test.assert(deliveredChanged);
    Test.assertEqual(3, Library.held(delivered).size());
    Test.assertEqual(4, Library.held(delivered)[2]);
    Test.assert(!wholeChanged);
    Test.assertEqual(2, Library.held(whole).size());
    Test.assert(goneChanged);
    Test.assertEqual(0, Library.held(gone).size());
    return true;
}

(:test)
function pendingBooksAreTheOnesASyncCanStillBringIn(logger as Logger) as Boolean {
    Test.assert(Library.pending("preparing", 0, 0));
    Test.assert(Library.pending("ready", 12, 0));
    Test.assert(Library.pending("ready", 12, 5));
    // Every file held, but the server was not told yet.
    Test.assert(Library.pending("ready", 12, 12));
    Test.assert(!Library.pending("delivered", 12, 12));
    Test.assert(!Library.pending("failed", 0, 0));
    Test.assert(!Library.pending("expired", 12, 3));
    Test.assert(!Library.pending(Library.LOCAL, 12, 3));
    return true;
}

(:test)
function syncNeededWhileACodeIsLiveOrABookIsPending(logger as Logger) as Boolean {
    var kept = TestStorage.keep();
    var idle = Library.syncNeeded(1000);
    Library.expect(1500);
    var codeLive = Library.syncNeeded(1499);
    var codeDead = Library.syncNeeded(1500);
    Storage.setValue(Library.IDS_KEY, ["test_a", "test_b"]);
    Library.save("test_a", TestStorage.book("delivered", 2, [7, 8]));
    Library.save("test_b", TestStorage.book("failed", 0, []));
    var nothingPending = Library.syncNeeded(2000);
    Library.save("test_b", TestStorage.book("preparing", 0, []));
    var preparing = Library.syncNeeded(2000);
    Library.save("test_b", TestStorage.book("ready", 3, [9]));
    var filesMissing = Library.syncNeeded(2000);
    TestStorage.restore(kept, ["test_a", "test_b"]);

    Test.assert(!idle);
    Test.assert(codeLive);
    // Once the code can no longer be used and no book is pending, the watch stops asking.
    Test.assert(!codeDead);
    Test.assert(!nothingPending);
    Test.assert(preparing);
    Test.assert(filesMissing);
    return true;
}

(:test)
function mirrorKeepsHeldFilesAndDropsOnlyUnlistedBooks(logger as Logger) as Boolean {
    var kept = TestStorage.keep();
    Storage.setValue(Library.IDS_KEY, ["test_gone", "test_local", "test_kept"]);
    Library.save("test_gone", TestStorage.book("delivered", 2, [1, 2]));
    Library.save("test_local", TestStorage.book(Library.LOCAL, 2, [3, 4]));
    Library.save("test_kept", TestStorage.book("ready", 3, [5, 6]));
    Library.saveResume("test_gone", [1, 40]);
    Library.saveResume("test_kept", [0, 90]);
    Library.expect(5000);

    Library.mirror(
        [
            {"id" => "test_new", "t" => "New", "a" => "Ann", "s" => "preparing", "n" => 0},
            {"id" => "test_kept", "t" => "Kept", "a" => null, "s" => "delivered", "n" => 3}
        ] as Array<Dictionary>
    );
    var ids = Library.ids();
    var keptRecord = Library.get("test_kept") as Library.Record;
    var keptFiles = Library.held(keptRecord);
    var keptStatus = keptRecord["s"];
    var keptSpot = (Library.resume("test_kept") as Playback.Resume)[1];
    var newRecord = Library.get("test_new") as Library.Record;
    var goneDropped = Library.get("test_gone") == null && Library.resume("test_gone") == null;
    var tracked = Library.tracked();
    var waiting = Storage.getValue(Library.AWAITING_KEY);
    TestStorage.restore(kept, ["test_gone", "test_local", "test_kept", "test_new"]);

    // The server's order, then the books only the watch knows.
    Test.assertEqual(3, ids.size());
    Test.assertEqual("test_new", ids[0]);
    Test.assertEqual("test_kept", ids[1]);
    Test.assertEqual("test_local", ids[2]);
    // A listed book keeps its downloaded files and its spot, and takes the server's status.
    Test.assertEqual(2, keptFiles.size());
    Test.assertEqual(5, keptFiles[0]);
    Test.assertEqual("delivered", keptStatus);
    Test.assertEqual(90, keptSpot);
    Test.assertEqual("Ann", newRecord["a"]);
    Test.assertEqual(0, Library.held(newRecord).size());
    Test.assert(goneDropped);
    // prune() deletes every cached file that is not in here: only the unlisted book's.
    Test.assertEqual(4, tracked.size());
    Test.assert(!tracked.hasKey(1) && !tracked.hasKey(2));
    Test.assert(tracked.hasKey(3) && tracked.hasKey(4) && tracked.hasKey(5) && tracked.hasKey(6));
    // The awaited book turned up, so its code no longer keeps the watch asking for syncs.
    Test.assert(waiting == null);
    return true;
}

(:test)
function mirrorKeepsTheFileCountOfABookPurgedBeforeItsAcknowledge(logger as Logger) as Boolean {
    var kept = TestStorage.keep();
    Storage.setValue(Library.IDS_KEY, ["test_full", "test_partial"]);
    Library.save("test_full", TestStorage.book("ready", 2, [1, 2]));
    Library.save("test_partial", TestStorage.book("ready", 3, [3]));

    // The server deleted both books' files and chapter rows, so it lists them with no files.
    Library.mirror(
        [
            {"id" => "test_full", "t" => "Full", "a" => null, "s" => "expired", "n" => 0},
            {"id" => "test_partial", "t" => "Partial", "a" => null, "s" => "expired", "n" => 0}
        ] as Array<Dictionary>
    );
    var full = Library.get("test_full") as Library.Record;
    var partial = Library.get("test_partial") as Library.Record;
    var fullLine = Library.describe("expired", full["n"] as Number, Library.held(full).size());
    var partialLine = Library.describe(
        "expired",
        partial["n"] as Number,
        Library.held(partial).size()
    );
    var asking = Library.syncNeeded(0);
    TestStorage.restore(kept, ["test_full", "test_partial"]);

    Test.assertEqual("On watch", fullLine);
    Test.assertEqual("Expired", partialLine);
    Test.assert(!asking);
    return true;
}

(:test)
function detachKeepsTheBooksOnTheWatchWhenTheServerForgotIt(logger as Logger) as Boolean {
    var kept = TestStorage.keep();
    Storage.setValue(Library.IDS_KEY, ["test_a", "test_b", "test_c"]);
    Library.save("test_a", TestStorage.book("delivered", 2, [1, 2]));
    Library.save("test_b", TestStorage.book("preparing", 0, []));
    Library.save("test_c", TestStorage.book("ready", 5, [3]));

    Library.detach();
    // What the next sync does: the new registration's library lists none of these books.
    Library.mirror([] as Array<Dictionary>);
    var ids = Library.ids();
    var status = (Library.get("test_a") as Library.Record)["s"];
    var files = Library.tracked().size();
    var emptyDropped = Library.get("test_b") == null;
    var asking = Library.syncNeeded(0);
    TestStorage.restore(kept, ["test_a", "test_b", "test_c"]);

    Test.assertEqual(2, ids.size());
    Test.assertEqual("test_a", ids[0]);
    Test.assertEqual("test_c", ids[1]);
    Test.assertEqual(Library.LOCAL, status);
    Test.assertEqual(3, files);
    // A book without a file has nothing to keep, and nothing of these can sync any more.
    Test.assert(emptyDropped);
    Test.assert(!asking);
    return true;
}

(:test)
function playingIsTheChosenBookWhileItHasFiles(logger as Logger) as Boolean {
    var kept = TestStorage.keep();
    Storage.setValue(Library.IDS_KEY, ["test_a", "test_b", "test_c"]);
    Library.save("test_a", TestStorage.book("preparing", 0, []));
    Library.save("test_b", TestStorage.book("delivered", 2, [1, 2]));
    Library.save("test_c", TestStorage.book("ready", 5, [3]));
    var first = Library.playing();
    Library.play("test_c");
    var chosen = Library.playing();
    Library.play("test_a");
    var chosenHasNoFiles = Library.playing();
    Library.play("test_gone");
    var chosenIsGone = Library.playing();
    Library.drop("test_b");
    Library.drop("test_c");
    var nothingToPlay = Library.playing();
    TestStorage.restore(kept, ["test_a", "test_b", "test_c"]);

    Test.assertEqual("test_b", first);
    Test.assertEqual("test_c", chosen);
    Test.assertEqual("test_b", chosenHasNoFiles);
    Test.assertEqual("test_b", chosenIsGone);
    Test.assert(nothingToPlay == null);
    return true;
}

(:test)
function forgetDropsTheBookItsSpotAndItsSelection(logger as Logger) as Boolean {
    var stored = TestStorage.keep();
    var record = TestStorage.book("delivered", 2, [7, 8]);
    Storage.setValue(Library.IDS_KEY, ["test_a", "test_b"]);
    Library.save("test_a", record);
    Library.save("test_b", record);
    Library.saveResume("test_a", [1, 40]);
    Library.saveResume("test_b", [0, 90]);
    Library.play("test_a");

    Library.forget("test_a");
    var left = Library.ids();
    var removed = Library.get("test_a") == null && Library.resume("test_a") == null;
    var kept = Library.get("test_b") != null && (Library.resume("test_b") as Playback.Resume)[1] == 90;
    var unselected = Storage.getValue(Library.PLAYING_KEY) == null;
    TestStorage.restore(stored, ["test_a", "test_b"]);

    Test.assertEqual(1, left.size());
    Test.assertEqual("test_b", left[0]);
    Test.assert(removed);
    Test.assert(kept);
    Test.assert(unselected);
    return true;
}
