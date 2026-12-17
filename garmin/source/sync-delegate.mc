import Toybox.Application;
import Toybox.Communications;
import Toybox.Lang;
import Toybox.Media;
import Toybox.Time;
import Toybox.WatchUi;

// A Wi-Fi sync run: read every library page, mirror it (Library.apply deletes unlisted books),
// list the files of every ready book, then for each of them download its missing files one at a
// time and acknowledge it once every file is held. A failed library read changes nothing on the
// watch.
class SyncDelegate extends Communications.SyncDelegate {
    // Set by "Sync now", so that sync runs even when the watch is waiting for nothing.
    static const REQUESTED_KEY = "syncRequested";

    private var _token as String = "";
    private var _books as Array<Dictionary> = [];
    // The books still to list, then the listed ones still to fetch: [book id, file ids, sizes].
    private var _queue as Array<String> = [];
    private var _plans as Array<Array> = [];
    private var _bookId as String = "";
    private var _record as Library.Record = {};
    private var _chapters as Array<Dictionary> = [];
    private var _chapterIds as Array<String> = [];
    private var _sizes as Array<Number> = [];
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
        WatchApi.getPage("/api/watch/library", 0, _token, method(:onLibraryPage));
    }

    // Stopped by the user or the system: reported as a failure, never as a finished sync.
    function onStopSync() as Void {
        _stopped = true;
        Communications.cancelAllRequests();
        complete(WatchUi.loadResource(Rez.Strings.SyncStopped) as String);
    }

    function onLibraryPage(responseCode as Number, data as WatchApi.Body) as Void {
        if (_stopped) {
            return;
        }

        var page = WatchApi.parseLibraryPage(responseCode, data);

        if (page == null) {
            finish(responseCode);
            return;
        }

        _books.addAll(page[:items] as Array<Dictionary>);
        var next = page[:next];

        if (next != null) {
            WatchApi.getPage("/api/watch/library", next, _token, method(:onLibraryPage));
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
        listNextBook();
    }

    // Every queued book is listed before any file downloads, so progress knows the total size.
    // shortcut: all their file ids are in memory at once (about 5 kB per 100 files of 512 kB), fine
    // at the server's 2 pending books; list one book at a time if that cap is raised a lot.
    private function listNextBook() as Void {
        if (_queue.size() == 0) {
            nextBook();
            return;
        }

        _bookId = _queue[0];
        _queue = _queue.slice(1, null);
        _chapters = [];
        fetchChapters(0);
    }

    private function fetchChapters(page as Number) as Void {
        WatchApi.getPage(
            "/api/watch/books/" + _bookId + "/chapters",
            page,
            _token,
            method(:onChaptersPage)
        );
    }

    function onChaptersPage(responseCode as Number, data as WatchApi.Body) as Void {
        if (_stopped) {
            return;
        }

        var page = WatchApi.parseChaptersPage(responseCode, data);

        // The book is left out of this run; the failure is reported when the run ends.
        if (page == null) {
            _error = responseCode;
            listNextBook();
            return;
        }

        _chapters.addAll(page[:items] as Array<Dictionary>);
        var next = page[:next];

        if (next != null) {
            fetchChapters(next);
            return;
        }

        var files = Library.order(_chapters);
        var sizes = files[1];
        _chapters = [];

        // Files download in playback order, so the held ones are always the first chapters.
        var held = Library.held(Library.get(_bookId) as Library.Record).size();

        for (var i = held; i < sizes.size(); i++) {
            _kbToFetch += sizes[i];
        }

        _plans.add([_bookId, files[0], sizes]);
        listNextBook();
    }

    private function nextBook() as Void {
        if (_plans.size() == 0) {
            finish(_error);
            return;
        }

        var plan = _plans[0];
        _plans = _plans.slice(1, null);
        _bookId = plan[0] as String;
        _chapterIds = plan[1] as Array<String>;
        _sizes = plan[2] as Array<Number>;
        _record = Library.get(_bookId) as Library.Record;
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
            WatchApi.acknowledge(_token, _bookId, _chapterIds, method(:onAcknowledged));
        }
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

        // A failed ack is retried by the next sync: every file is held, so it only acknowledges.
        if (responseCode == 200 && data instanceof Dictionary && data["s"] instanceof String) {
            _record["s"] = data["s"] as String;
            Library.save(_bookId, _record);
        } else {
            _error = responseCode;
        }

        nextBook();
    }

    // Moves on to the next book; the failure is reported when the run ends.
    private function skipBook(responseCode as Number) as Void {
        _error = responseCode;
        nextBook();
    }

    // The share of this run's bytes that is on the watch, `currentKb` of them from the file that
    // is downloading.
    private function reportProgress(currentKb as Number) as Void {
        if (_kbToFetch > 0) {
            var percent = (100 * (_kbFetched + currentKb)) / _kbToFetch;
            Communications.notifySyncProgress(percent < 100 ? percent : 100);
        }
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
