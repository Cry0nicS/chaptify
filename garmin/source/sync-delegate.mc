import Toybox.Application;
import Toybox.Communications;
import Toybox.Lang;
import Toybox.Media;
import Toybox.WatchUi;

// A Wi-Fi sync run: read every library page, mirror it (Library.apply deletes unlisted books),
// then for each ready book download its missing files one at a time and acknowledge it once every
// file is held. A failed library read changes nothing on the watch.
class SyncDelegate extends Communications.SyncDelegate {
    // Set by "Sync now", so system-started syncs don't run (and repeat) with nothing asked for.
    static const REQUESTED_KEY = "syncRequested";

    private var _token as String = "";
    private var _books as Array<Dictionary> = [];
    private var _queue as Array<String> = [];
    private var _bookId as String = "";
    private var _record as Library.Record = {};
    private var _chapters as Array<Dictionary> = [];
    private var _chapterIds as Array<String> = [];
    private var _filesToFetch as Number = 0;
    private var _filesFetched as Number = 0;
    private var _error as Number? = null;

    function initialize() {
        SyncDelegate.initialize();
    }

    // Starts a sync from the menu. The system then relaunches the app in sync mode.
    static function request() as Void {
        Storage.setValue(REQUESTED_KEY, true);

        if (Communications has :startSync2) {
            Communications.startSync2({
                :message => WatchUi.loadResource(Rez.Strings.Syncing) as String
            });
        } else {
            Communications.startSync();
        }
    }

    function isSyncNeeded() as Boolean {
        return Storage.getValue(REQUESTED_KEY) instanceof Boolean &&
            Storage.getValue(WatchApi.TOKEN_KEY) != null;
    }

    function onStartSync() as Void {
        _token = Storage.getValue(WatchApi.TOKEN_KEY) as String;
        WatchApi.getPage("/api/watch/library", 0, _token, method(:onLibraryPage));
    }

    // Stopped by the user or the system: reported as a failure, never as a finished sync.
    function onStopSync() as Void {
        Communications.cancelAllRequests();
        complete(WatchUi.loadResource(Rez.Strings.SyncStopped) as String);
    }

    function onLibraryPage(responseCode as Number, data as WatchApi.Body) as Void {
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
            var files = record["n"] as Number;
            var held = Library.held(record).size();

            if (Library.action(record["s"] as String, files, held) != :skip) {
                _queue.add(id);
                _filesToFetch += files - held;
            }
        }

        _books = [];
        nextBook();
    }

    private function nextBook() as Void {
        if (_queue.size() == 0) {
            finish(_error);
            return;
        }

        _bookId = _queue[0];
        _queue = _queue.slice(1, null);
        _record = Library.get(_bookId) as Library.Record;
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
        var page = WatchApi.parseChaptersPage(responseCode, data);

        if (page == null) {
            skipBook(responseCode);
            return;
        }

        _chapters.addAll(page[:items] as Array<Dictionary>);
        var next = page[:next];

        if (next != null) {
            fetchChapters(next);
        } else {
            _chapterIds = Library.order(_chapters);
            _chapters = [];
            fetchNextFile();
        }
    }

    // Files download in playback order, so the held ones are always the first chapters.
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
        var ref = data as Object?;

        if (responseCode != 200 || !(ref instanceof Media.ContentRef)) {
            skipBook(responseCode);
            return;
        }

        // Recorded at once, so an interrupted sync resumes after this file.
        Library.held(_record).add(ref.getId() as Number);
        Library.save(_bookId, _record);
        _filesFetched++;
        reportProgress(0.0);
        fetchNextFile();
    }

    function onFileProgress(bytes as Number, size as Number?) as Void {
        if (size != null && size > 0) {
            reportProgress(bytes.toFloat() / size);
        }
    }

    function onAcknowledged(responseCode as Number, data as WatchApi.Body) as Void {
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

    private function reportProgress(currentFile as Float) as Void {
        if (_filesToFetch > 0) {
            var percent = (100 * (_filesFetched + currentFile)) / _filesToFetch;
            Communications.notifySyncProgress(percent.toNumber() < 100 ? percent.toNumber() : 100);
        }
    }

    private function finish(error as Number?) as Void {
        complete(
            error == null
                ? null
                : (WatchUi.loadResource(WatchApi.errorMessage(error)) as String) +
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
