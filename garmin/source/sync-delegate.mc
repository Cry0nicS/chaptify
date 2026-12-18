import Toybox.Application;
import Toybox.Communications;
import Toybox.Lang;
import Toybox.Media;
import Toybox.Time;
import Toybox.WatchUi;

// A Wi-Fi sync run: read every library page, mirror it (Library.apply deletes unlisted books),
// then for each ready book in turn list its files, download the missing ones one at a time and
// acknowledge it once every file is held. Only one book's plan is in memory at a time. A failed
// library read changes nothing on the watch.
class SyncDelegate extends Communications.SyncDelegate {
    // Set by "Sync now", so that sync runs even when the watch is waiting for nothing.
    static const REQUESTED_KEY = "syncRequested";

    private var _token as String = "";
    private var _books as Array<Dictionary> = [];
    // The cursor of the page request in flight, which its response must move on from.
    private var _cursor as Number = 0;
    // The books still to sync after the current one, and how many this run syncs.
    private var _queue as Array<String> = [];
    private var _booksTotal as Number = 0;
    private var _bookId as String = "";
    private var _record as Library.Record = {};
    // The current book's files while its pages arrive (see Library.insert), then its ids and sizes.
    private var _plan as Array<Array> = [];
    private var _chapterIds as Array<String> = [];
    private var _sizes as Array<Number> = [];
    // How many of the current book's ids the server has acknowledged in this run.
    private var _acked as Number = 0;
    private var _kbToFetch as Number = 0;
    private var _kbFetched as Number = 0;
    private var _error as Number? = null;
    // Set by onStopSync: a response that still arrives must not carry the run on.
    private var _stopped as Boolean = false;

    function initialize() {
        SyncDelegate.initialize();
    }

    // Starts a sync from the menu; the system then relaunches the app in sync mode. False on a
    // watch that is not linked, which has nothing to sync with.
    static function request() as Boolean {
        if (Storage.getValue(WatchApi.TOKEN_KEY) == null) {
            return false;
        }

        Storage.setValue(REQUESTED_KEY, true);

        if (Communications has :startSync2) {
            Communications.startSync2({
                :message => WatchUi.loadResource(Rez.Strings.Syncing) as String
            });
        } else {
            Communications.startSync();
        }

        return true;
    }

    // True after "Sync now" and while the watch waits for a book, so a sync the system starts on
    // its own collects that book; false otherwise, so system syncs don't repeat for nothing.
    // shortcut: a pending book keeps this true while every sync ends in 401 (server reset), until
    // "Add a book" links the watch again; stop asking after a 401 if resets turn out to happen.
    function isSyncNeeded() as Boolean {
        return Storage.getValue(WatchApi.TOKEN_KEY) != null &&
            (Storage.getValue(REQUESTED_KEY) instanceof Boolean ||
                Library.syncNeeded(Time.now().value()));
    }

    function onStartSync() as Void {
        _token = Storage.getValue(WatchApi.TOKEN_KEY) as String;
        getPage("/api/watch/library", 0, method(:onLibraryPage));
    }

    // Stopped by the user or the system: reported as a failure, never as a finished sync.
    function onStopSync() as Void {
        _stopped = true;
        Communications.cancelAllRequests();
        complete(WatchUi.loadResource(Rez.Strings.SyncStopped) as String);
    }

    private function getPage(
        path as String,
        cursor as Number,
        callback as WatchApi.Callback
    ) as Void {
        _cursor = cursor;
        WatchApi.getPage(path, cursor, _token, callback);
    }

    function onLibraryPage(responseCode as Number, data as WatchApi.Body) as Void {
        if (_stopped) {
            return;
        }

        var page = WatchApi.parseLibraryPage(responseCode, data, _cursor);

        if (page == null) {
            finish(responseCode);
            return;
        }

        _books.addAll(page[:items] as Array<Dictionary>);
        var next = page[:next];

        if (next != null) {
            getPage("/api/watch/library", next, method(:onLibraryPage));
            return;
        }

        Library.apply(_books);

        for (var i = 0; i < _books.size(); i++) {
            var id = _books[i]["id"] as String;
            var record = Library.get(id) as Library.Record;
            var held = Library.held(record).size();

            if (Library.action(record["s"] as String, record["n"] as Number, held) != :skip) {
                _queue.add(id);
            }
        }

        _books = [];
        _booksTotal = _queue.size();
        nextBook();
    }

    // Starts on the next queued book, letting go of the previous one's plan first.
    private function nextBook() as Void {
        _plan = [];
        _chapterIds = [];
        _sizes = [];

        if (_queue.size() == 0) {
            finish(_error);
            return;
        }

        _bookId = _queue[0];
        _queue = _queue.slice(1, null);
        _record = Library.get(_bookId) as Library.Record;
        _plan = [[], [], [], []];
        fetchChapters(0);
    }

    private function fetchChapters(cursor as Number) as Void {
        getPage("/api/watch/books/" + _bookId + "/chapters", cursor, method(:onChaptersPage));
    }

    function onChaptersPage(responseCode as Number, data as WatchApi.Body) as Void {
        if (_stopped) {
            return;
        }

        var page = WatchApi.parseChaptersPage(responseCode, data, _cursor);

        // The book is left out of this run; the failure is reported when the run ends.
        if (page == null) {
            skipBook(responseCode);
            return;
        }

        // Only each file's id, size and position stay; the rest of the page goes with `data`.
        var chapters = page[:items] as Array<Dictionary>;

        for (var i = 0; i < chapters.size(); i++) {
            Library.insert(_plan, chapters[i]);
        }

        var next = page[:next];

        if (next != null) {
            fetchChapters(next);
            return;
        }

        _chapterIds = _plan[0] as Array<String>;
        _sizes = _plan[1] as Array<Number>;
        _plan = [];

        // Files download in playback order, so the held ones are always the first chapters.
        _kbToFetch = 0;
        _kbFetched = 0;

        for (var i = Library.held(_record).size(); i < _sizes.size(); i++) {
            _kbToFetch += _sizes[i];
        }

        _acked = 0;
        fetchNextFile();
    }

    private function fetchNextFile() as Void {
        var held = Library.held(_record).size();

        if (held < _chapterIds.size()) {
            WatchApi.downloadAudio(
                _token,
                _chapterIds[held],
                method(:onFile),
                method(:onFileProgress)
            );
        } else {
            acknowledgeNext();
        }
    }

    // Sends the next batch of ids, after checking that every held file is still in the media
    // cache: one that went missing is downloaded again by the next sync, never acknowledged.
    private function acknowledgeNext() as Void {
        if (Library.reconcile(_record, Library.cachedIds())) {
            Library.save(_bookId, _record);
            skipBook(Communications.UNKNOWN_ERROR);
            return;
        }

        WatchApi.acknowledge(
            _token,
            _bookId,
            WatchApi.batch(_chapterIds, _acked),
            method(:onAcknowledged)
        );
    }

    // The SDK types `data` as a JSON body, but an audio download hands over a Media.ContentRef.
    function onFile(responseCode as Number, data as Communications.ContentType?) as Void {
        if (_stopped) {
            return;
        }

        var ref = data as Object?;

        if (responseCode != 200 || !(ref instanceof Media.ContentRef)) {
            skipBook(responseCode);
            return;
        }

        // Recorded at once, so an interrupted sync resumes after this file.
        var held = Library.held(_record);
        _kbFetched += _sizes[held.size()];
        held.add(ref.getId() as Number);
        Library.save(_bookId, _record);
        reportProgress(0);
        fetchNextFile();
    }

    function onFileProgress(bytes as Number, size as Number?) as Void {
        if (!_stopped) {
            reportProgress(bytes / 1024);
        }
    }

    function onAcknowledged(responseCode as Number, data as WatchApi.Body) as Void {
        if (_stopped) {
            return;
        }

        // A failed batch ends the book's acknowledgement; the next sync sends it all again, and the
        // server keeps what it already took.
        if (
            responseCode != 200 ||
            !(data instanceof Dictionary) ||
            !(data["s"] instanceof String)
        ) {
            skipBook(responseCode);
            return;
        }

        _acked += WatchApi.ACK_BATCH;

        if (_acked < _chapterIds.size()) {
            acknowledgeNext();
            return;
        }

        // Only the last batch's answer can say the book was delivered.
        _record["s"] = data["s"] as String;
        Library.save(_bookId, _record);
        nextBook();
    }

    // Moves on to the next book; the failure is reported when the run ends.
    private function skipBook(responseCode as Number) as Void {
        _error = responseCode;
        nextBook();
    }

    // The share of this run's books that is done, the current one counted by the share of its
    // missing bytes that is on the watch, `currentKb` of them from the file that is downloading.
    private function reportProgress(currentKb as Number) as Void {
        var book = _kbToFetch > 0 ? (100 * (_kbFetched + currentKb)) / _kbToFetch : 0;
        var done = _booksTotal - _queue.size() - 1;
        Communications.notifySyncProgress(
            (100 * done + (book < 100 ? book : 100)) / (_booksTotal > 0 ? _booksTotal : 1)
        );
    }

    // The sync screen shows one clipped line, so a failure gets the short message and its code.
    private function finish(error as Number?) as Void {
        complete(
            error == null
                ? null
                : (WatchUi.loadResource(WatchApi.errorMessage(error, true)) as String) +
                      " (" +
                      error +
                      ")"
        );
    }

    // A null message reports success.
    private function complete(message as String?) as Void {
        Storage.deleteValue(REQUESTED_KEY);
        Communications.notifySyncComplete(message);
    }
}
