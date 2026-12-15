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
