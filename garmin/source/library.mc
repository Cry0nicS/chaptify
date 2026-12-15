import Toybox.Application;
import Toybox.Lang;
import Toybox.Media;
import Toybox.WatchUi;

// The books on the watch: one Storage record per book, never one per file, so storage grows with
// books. Storage "books" holds the listed book ids in library order; "book:<id>" holds
// {"t" title, "a" author or null, "s" server status, "n" file count, "r" ContentRef ids of the
// files downloaded so far, in playback order}; "pos:<id>" holds where the book was left
// ([file index, seconds]), kept apart so saving it doesn't rewrite the file list; "playing" holds
// the id of the book the player plays.
module Library {
    typedef Record as Dictionary<Storage.KeyType, Storage.ValueType>;

    const IDS_KEY = "books";
    const PLAYING_KEY = "playing";

    function ids() as Array<String> {
        var ids = Storage.getValue(IDS_KEY);

        return ids instanceof Array ? ids as Array<String> : [] as Array<String>;
    }

    function get(id as String) as Record? {
        return Storage.getValue("book:" + id) as Record?;
    }

    function save(id as String, record as Record) as Void {
        Storage.setValue("book:" + id, record);
    }

    function resume(id as String) as Playback.Resume? {
        return Storage.getValue("pos:" + id) as Playback.Resume?;
    }

    function saveResume(id as String, resume as Playback.Resume) as Void {
        Storage.setValue("pos:" + id, resume as Array<Storage.ValueType>);
    }

    // Makes `id` the book the player plays.
    function play(id as String) as Void {
        Storage.setValue(PLAYING_KEY, id);
    }

    // The book the player plays: the chosen one while it has files, else the first that has any.
    function playing() as String? {
        var ids = ids();
        var chosen = Storage.getValue(PLAYING_KEY);

        if (chosen instanceof String && ids.indexOf(chosen) >= 0) {
            ids = [chosen].addAll(ids);
        }

        for (var i = 0; i < ids.size(); i++) {
            var record = get(ids[i]);

            if (record != null && held(record).size() > 0) {
                return ids[i];
            }
        }

        return null;
    }

    // Drops a book removed on the watch: its record, its spot and its selection. Call prune()
    // afterwards to delete its files.
    function forget(id as String) as Void {
        var ids = ids();
        ids.remove(id);
        Storage.setValue(IDS_KEY, ids as Array<Storage.ValueType>);
        drop(id);

        if (id.equals(Storage.getValue(PLAYING_KEY))) {
            Storage.deleteValue(PLAYING_KEY);
        }
    }

    function drop(id as String) as Void {
        Storage.deleteValue("book:" + id);
        Storage.deleteValue("pos:" + id);
    }

    // The ContentRef ids of the book's downloaded files.
    function held(record as Record) as Array<Number> {
        return record["r"] as Array<Number>;
    }

    // Mirrors the server library: listed books get their record (keeping the files already held),
    // unlisted ones lose theirs, and prune() then deletes the files no record holds. Only call it
    // with a library that was read in full.
    function apply(books as Array<Dictionary>) as Void {
        var listed = new Array<String>[books.size()];

        for (var i = 0; i < books.size(); i++) {
            var book = books[i];
            var id = book["id"] as String;
            var record = get(id);
            save(id, {
                "t" => book["t"] as String,
                "a" => book["a"] instanceof String ? book["a"] as String : null,
                "s" => book["s"] as String,
                "n" => book["n"] as Number,
                "r" => record == null ? [] as Array<Number> : held(record)
            });
            listed[i] = id;
        }

        var gone = removed(ids(), books);
        Storage.setValue(IDS_KEY, listed as Array<Storage.ValueType>);

        for (var i = 0; i < gone.size(); i++) {
            drop(gone[i]);
        }

        prune();
    }

    // Deletes cached files that no book record holds: files of removed books, and any file whose
    // download finished but was never recorded because the app was stopped in between.
    function prune() as Void {
        var tracked = {} as Dictionary<Number, Boolean>;
        var ids = ids();

        for (var i = 0; i < ids.size(); i++) {
            var record = get(ids[i]);

            if (record != null) {
                var refs = held(record);

                for (var j = 0; j < refs.size(); j++) {
                    tracked[refs[j]] = true;
                }
            }
        }

        // Declared non-null, but null when the cache is empty.
        var iterator =
            Media.getContentRefIter({:contentType => Media.CONTENT_TYPE_AUDIO}) as
            Media.ContentRefIterator?;

        if (iterator == null) {
            return;
        }

        var orphans = [] as Array<Media.ContentRef>;
        var ref = iterator.next() as Media.ContentRef?;

        while (ref != null) {
            if (!tracked.hasKey(ref.getId() as Number)) {
                orphans.add(ref);
            }

            ref = iterator.next() as Media.ContentRef?;
        }

        for (var i = 0; i < orphans.size(); i++) {
            Media.deleteCachedItem(orphans[i]);
        }
    }

    // The local book ids the library no longer lists.
    function removed(localIds as Array<String>, books as Array<Dictionary>) as Array<String> {
        var listed = {} as Dictionary<String, Boolean>;

        for (var i = 0; i < books.size(); i++) {
            listed[books[i]["id"] as String] = true;
        }

        var gone = [] as Array<String>;

        for (var i = 0; i < localIds.size(); i++) {
            if (!listed.hasKey(localIds[i])) {
                gone.add(localIds[i]);
            }
        }

        return gone;
    }

    // The ids of a book's files ({id, i chapter index, p part index}) in playback order. An
    // insertion sort: Array.sort needs API 5 and books hold tens of files, not thousands.
    function order(chapters as Array<Dictionary>) as Array<String> {
        var sorted = [] as Array<Dictionary>;

        for (var i = 0; i < chapters.size(); i++) {
            var chapter = chapters[i];
            var at = sorted.size();

            while (at > 0 && comesBefore(chapter, sorted[at - 1])) {
                at--;
            }

            sorted = sorted.slice(0, at).add(chapter).addAll(sorted.slice(at, null));
        }

        var ids = new Array<String>[sorted.size()];

        for (var i = 0; i < sorted.size(); i++) {
            ids[i] = sorted[i]["id"] as String;
        }

        return ids;
    }

    function comesBefore(a as Dictionary, b as Dictionary) as Boolean {
        var ai = a["i"] as Number;
        var bi = b["i"] as Number;

        return ai < bi || (ai == bi && (a["p"] as Number) < (b["p"] as Number));
    }

    // What a sync does for a listed book: fetch its missing files, acknowledge it once every file
    // is held, or nothing. Only `ready` books still have files on the server; `delivered` ones
    // were acknowledged and purged.
    function action(status as String, files as Number, held as Number) as Symbol {
        if (!status.equals("ready") || files == 0) {
            return :skip;
        }

        return held < files ? :download : :acknowledge;
    }

    // The status line a book shows with on the watch.
    function describe(status as String, files as Number, held as Number) as String {
        if (files > 0 && held >= files) {
            return WatchUi.loadResource(Rez.Strings.OnWatch) as String;
        }

        var label = {
            "preparing" => Rez.Strings.Preparing,
            "failed" => Rez.Strings.Failed,
            "expired" => Rez.Strings.Expired
        }[status] as ResourceId?;

        if (label != null) {
            return WatchUi.loadResource(label) as String;
        }

        if (held == 0 && status.equals("ready")) {
            return WatchUi.loadResource(Rez.Strings.ReadyToSync) as String;
        }

        return Lang.format(WatchUi.loadResource(Rez.Strings.FilesHeld) as String, [held, files]);
    }
}
