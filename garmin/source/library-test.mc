import Toybox.Application;
import Toybox.Lang;
import Toybox.Test;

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
    Test.assertEqual("Failed", Library.describe("failed", 0, 0));
    Test.assertEqual("Expired", Library.describe("expired", 12, 0));
    return true;
}

(:test)
function orderSortsFilesByChapterThenPart(logger as Logger) as Boolean {
    var ids = Library.order(
        [
            {"id" => "c2p1", "i" => 2, "p" => 1},
            {"id" => "c0p0", "i" => 0, "p" => 0},
            {"id" => "c2p0", "i" => 2, "p" => 0},
            {"id" => "c1p0", "i" => 1, "p" => 0}
        ] as Array<Dictionary>
    );

    Test.assertEqual(4, ids.size());
    Test.assertEqual("c0p0", ids[0]);
    Test.assertEqual("c1p0", ids[1]);
    Test.assertEqual("c2p0", ids[2]);
    Test.assertEqual("c2p1", ids[3]);
    Test.assertEqual(0, Library.order([] as Array<Dictionary>).size());
    return true;
}

(:test)
function forgetDropsTheBookItsSpotAndItsSelection(logger as Logger) as Boolean {
    // Runs against the simulator's app storage, so it keeps what was there.
    var ids = Storage.getValue(Library.IDS_KEY);
    var playing = Storage.getValue(Library.PLAYING_KEY);
    var record = {"t" => "A", "a" => null, "s" => "delivered", "n" => 2, "r" => [7, 8]};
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
    Library.forget("test_b");
    Storage.setValue(Library.IDS_KEY, ids as Storage.ValueType);
    Storage.setValue(Library.PLAYING_KEY, playing as Storage.ValueType);

    Test.assertEqual(1, left.size());
    Test.assertEqual("test_b", left[0]);
    Test.assert(removed);
    Test.assert(kept);
    Test.assert(unselected);
    return true;
}
