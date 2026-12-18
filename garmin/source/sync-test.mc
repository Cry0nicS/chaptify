import Toybox.Application;
import Toybox.Lang;
import Toybox.Test;

(:test)
function syncIsNeededOnlyOnALinkedWatchThatWaitsForSomething(logger as Logger) as Boolean {
    var kept = TestStorage.keep();
    var token = Storage.getValue(WatchApi.TOKEN_KEY);
    var requested = Storage.getValue(SyncDelegate.REQUESTED_KEY);
    Storage.deleteValue(WatchApi.TOKEN_KEY);
    Storage.deleteValue(SyncDelegate.REQUESTED_KEY);
    var sync = new SyncDelegate();
    Library.expect(2147483647);
    // Never linked: a code can't have been shown, and there is no one to ask.
    var unlinked = sync.isSyncNeeded();
    Storage.setValue(WatchApi.TOKEN_KEY, "test-token");
    var awaitingABook = sync.isSyncNeeded();
    Storage.deleteValue(Library.AWAITING_KEY);
    // Nothing pending: a sync the system starts on its own must not run.
    var idle = sync.isSyncNeeded();
    Storage.setValue(SyncDelegate.REQUESTED_KEY, true);
    var syncNow = sync.isSyncNeeded();
    Storage.setValue(WatchApi.TOKEN_KEY, token);
    Storage.setValue(SyncDelegate.REQUESTED_KEY, requested);
    TestStorage.restore(kept, [] as Array<String>);

    Test.assert(!unlinked);
    Test.assert(awaitingABook);
    Test.assert(!idle);
    Test.assert(syncNow);
    return true;
}

(:test)
function aStoppedSyncIgnoresTheResponsesThatStillArrive(logger as Logger) as Boolean {
    var kept = TestStorage.keep();
    var requested = Storage.getValue(SyncDelegate.REQUESTED_KEY);
    var sync = new SyncDelegate();
    // Also ends the run, which clears the "Sync now" flag.
    sync.onStopSync();
    // Carried on, this saves the acknowledged status and moves to the next book.
    sync.onAcknowledged(200, {"s" => "delivered"});
    var carriedOn = Library.get("") != null;
    Storage.setValue(SyncDelegate.REQUESTED_KEY, requested);
    TestStorage.restore(kept, [""]);

    Test.assert(!carriedOn);
    return true;
}

(:test)
function pruneLeavesTheFilesOfTheBookInThePlayerForLater(logger as Logger) as Boolean {
    var flag = Storage.getValue(Library.ORPHANS_KEY);
    // The player holds a book that has no record any more, as after Remove or Forget.
    Library.inPlayer = "test_removed";
    var deleted = Library.prune();
    var leftForLater = Storage.getValue(Library.ORPHANS_KEY) != null;
    Library.inPlayer = null;
    Storage.setValue(Library.ORPHANS_KEY, flag);

    Test.assert(!deleted);
    Test.assert(leftForLater);
    return true;
}

(:test)
function theIteratorOffersNothingOnceItsFilesAreDeleted(logger as Logger) as Boolean {
    var kept = TestStorage.keep();
    Storage.setValue(Library.IDS_KEY, ["test_a"]);
    // Files 1 and 2 are not in the media cache, as after Remove deleted them.
    Library.save("test_a", TestStorage.book("delivered", 2, [1, 2]));
    var iterator = new ContentIterator();
    var current = iterator.get();
    var after = iterator.peekNext();
    var next = iterator.next();
    Library.inPlayer = null;
    TestStorage.restore(kept, ["test_a"]);

    // Before, each of these crashed the app.
    Test.assert(current == null);
    Test.assert(after == null);
    Test.assert(next == null);
    return true;
}

(:test)
function aLibraryPageThatIsNotAFullReadLeavesTheBooksOnTheWatch(logger as Logger) as Boolean {
    var kept = TestStorage.keep();
    var requested = Storage.getValue(SyncDelegate.REQUESTED_KEY);
    Storage.setValue(Library.IDS_KEY, ["test_a"]);
    Library.save("test_a", TestStorage.book("delivered", 2, [1, 2]));
    // No `next`, then a `next` that asks for the first page again: each ends the run as failed.
    new SyncDelegate().onLibraryPage(200, {"b" => []});
    new SyncDelegate().onLibraryPage(200, {"b" => [], "next" => 0});
    var ids = Library.ids();
    var record = Library.get("test_a");
    Storage.setValue(SyncDelegate.REQUESTED_KEY, requested);
    TestStorage.restore(kept, ["test_a"]);

    Test.assertEqual(1, ids.size());
    Test.assert(record != null);
    return true;
}
