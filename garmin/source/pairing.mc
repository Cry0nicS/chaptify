import Toybox.Application;
import Toybox.Lang;
import Toybox.Media;
import Toybox.Time;

// Registers the watch, fetches link codes, removes a book and forgets the watch, which also drops
// every book.
class Pairing {
    // How long after its code expires a book can still turn up: the server links an upload that
    // started while the code was valid, and an upload may run this long (NUXT_UPLOAD_MAX_SECONDS).
    private const UPLOAD_SECONDS = 7200;

    private var _view as StatusView;
    private var _retried as Boolean = false;
    private var _bookId as String = "";

    function initialize(view as StatusView) {
        _view = view;
    }

    // Registers first when the watch has no token yet, so registration happens once.
    function addBook() as Void {
        var token = Storage.getValue(WatchApi.TOKEN_KEY) as String?;

        if (token == null) {
            WatchApi.register(method(:onRegistered));
        } else {
            WatchApi.issueLinkCode(token, method(:onLinkCode));
        }
    }

    function onRegistered(responseCode as Number, data as Dictionary or String or Null) as Void {
        var token = WatchApi.parseToken(responseCode, data);

        if (token == null) {
            _view.showError(responseCode);
            return;
        }

        Storage.setValue(WatchApi.TOKEN_KEY, token);
        WatchApi.issueLinkCode(token, method(:onLinkCode));
    }

    function onLinkCode(responseCode as Number, data as Dictionary or String or Null) as Void {
        // The server no longer knows this token (revoked elsewhere, or its database was reset):
        // start over as a fresh device, once. The new device's library is empty, so the books
        // already on the watch are detached first, or the next sync would delete them.
        if (responseCode == 401 && !_retried) {
            _retried = true;
            Storage.deleteValue(WatchApi.TOKEN_KEY);
            Library.detach();
            addBook();
            return;
        }

        var linkCode = WatchApi.parseLinkCode(responseCode, data);

        if (linkCode == null) {
            _view.showError(responseCode);
        } else {
            // From here on the watch asks the system for a sync, to collect the book.
            Library.expect((linkCode[:expiresAt] as Moment).value() + UPLOAD_SECONDS);
            _view.showCode(linkCode);
        }
    }

    // The server drops the book from the library first, so the next sync doesn't bring it back.
    // A local-only book is one the server doesn't list, so it is dropped on the watch alone.
    function removeBook(bookId as String) as Void {
        _bookId = bookId;
        var record = Library.get(bookId);

        if (record != null && Library.LOCAL.equals(record["s"])) {
            dropBook();
            return;
        }

        WatchApi.removeBook(
            Storage.getValue(WatchApi.TOKEN_KEY) as String,
            bookId,
            method(:onBookRemoved)
        );
    }

    // Only a 200 removes the book: the route also answers 200 for a book already removed, and
    // anything else (the simulator reports an unreachable server as 404) means the server may
    // still list it.
    function onBookRemoved(responseCode as Number, data as Dictionary or String or Null) as Void {
        if (responseCode == 200) {
            dropBook();
        } else {
            _view.showError(responseCode);
        }
    }

    private function dropBook() as Void {
        Library.forget(_bookId);
        _view.showMessage(Rez.Strings.Removed);
        deleteFiles();
    }

    function forget() as Void {
        var token = Storage.getValue(WatchApi.TOKEN_KEY) as String?;

        if (token == null) {
            wipe();
        } else {
            WatchApi.revoke(token, method(:onRevoked));
        }
    }

    // Local state is cleared only once the server stops accepting the token (401 means it already
    // had), so a failed request never leaves a live token the watch can no longer revoke.
    function onRevoked(responseCode as Number, data as Dictionary or String or Null) as Void {
        if (responseCode == 200 || responseCode == 401) {
            wipe();
        } else {
            _view.showError(responseCode);
        }
    }

    private function wipe() as Void {
        Storage.clearValues();
        _view.showMessage(Rez.Strings.Forgotten);

        if (Library.inPlayer == null) {
            Media.resetContentCache();
        } else {
            deleteFiles();
        }
    }

    // Deletes the files no book holds any more. When they are the player's, they can't be deleted
    // under it (see Library.prune), so playback mode is relaunched: the player starts again on
    // what is left and the files go as it does, at the price of leaving this screen for the player.
    private function deleteFiles() as Void {
        if (!Library.prune()) {
            Media.startPlayback(null);
        }
    }
}
