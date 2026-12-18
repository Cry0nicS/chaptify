import Toybox.Application;
import Toybox.Lang;
import Toybox.Media;
import Toybox.WatchUi;

// The books on the watch: one Storage record per book, never one per file, so storage grows with
// books. Storage "books" holds the listed book ids in library order; "book:<id>" holds
// {"t" title, "a" author or null, "s" server status, "n" file count, "r" ContentRef ids of the
// files downloaded so far, in playback order}; "pos:<id>" holds where the book was left
// ([file index, seconds]), kept apart so saving it doesn't rewrite the file list; "playing" holds
// the id of the book the player plays; "awaiting" holds until when (epoch seconds) a book linked
// with the last code shown can still turn up; "orphans" is set while files wait to be deleted
// (see prune).
module Library {
    typedef Record as Dictionary<Storage.KeyType, Storage.ValueType>;

    const IDS_KEY = "books";
    const PLAYING_KEY = "playing";
    const AWAITING_KEY = "awaiting";
    const ORPHANS_KEY = "orphans";
    // The status of a book only the watch still knows (see detach); the server never sends it.
    const LOCAL = "local";

    // The book whose files the player was handed in this run of the app (see prune).
    var inPlayer as String? = null;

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

    // Nothing for a book without a record: the player can still report on one that was removed.
    function saveResume(id as String, resume as Playback.Resume) as Void {
        if (get(id) != null) {
            Storage.setValue("pos:" + id, resume as Array<Storage.ValueType>);
        }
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

    // Asks for syncs until `until` (epoch seconds): the book linked with the code just shown can
    // turn up in the library until then.
    function expect(until as Number) as Void {
        Storage.setValue(AWAITING_KEY, until);
    }

    // Whether a sync has something to collect: a link code was shown and its book can still turn
    // up, or a listed book is pending.
    function syncNeeded(now as Number) as Boolean {
        var until = Storage.getValue(AWAITING_KEY);

        if (until instanceof Number && now < until) {
            return true;
        }

        var ids = ids();

        for (var i = 0; i < ids.size(); i++) {
            var record = get(ids[i]);

            if (
                record != null &&
                pending(record["s"] as String, record["n"] as Number, held(record).size())
            ) {
                return true;
            }
        }

        return false;
    }

    // The server no longer knows this watch, so it will list none of its books. The ones with
    // files stay as local-only records, which mirror() keeps; the rest are dropped.
    function detach() as Void {
        var ids = ids();
        var kept = [] as Array<String>;

        for (var i = 0; i < ids.size(); i++) {
            var record = get(ids[i]);

            if (record != null && held(record).size() > 0) {
                record["s"] = LOCAL;
                save(ids[i], record);
                kept.add(ids[i]);
            } else {
                drop(ids[i]);
            }
        }

        Storage.setValue(IDS_KEY, kept as Array<Storage.ValueType>);
    }

    // Mirrors the server library, drops the refs of files no longer in the media cache, then
    // deletes the files no record holds any more. Only call it with a library read in full.
    function apply(books as Array<Dictionary>) as Void {
        mirror(books);
        var cached = cachedIds();
        var ids = ids();

        for (var i = 0; i < ids.size(); i++) {
            var record = get(ids[i]);

            if (record != null && reconcile(record, cached)) {
                save(ids[i], record);
            }
        }

        prune();
    }

    // The ContentRef ids of the audio files in the media cache, which the system can evict from
    // and the user can clear.
    function cachedIds() as Dictionary<Number, Boolean> {
        var cached = {} as Dictionary<Number, Boolean>;
        // Declared non-null, but null when the cache is empty.
        var iterator =
            Media.getContentRefIter({:contentType => Media.CONTENT_TYPE_AUDIO}) as
            Media.ContentRefIterator?;

        if (iterator == null) {
            return cached;
        }

        var ref = iterator.next() as Media.ContentRef?;

        while (ref != null) {
            cached[ref.getId() as Number] = true;
            ref = iterator.next() as Media.ContentRef?;
        }

        return cached;
    }

    // Drops the record's refs whose file is not in `cached`, so a sync downloads it again and never
    // acknowledges it. True when it dropped any. A ready book's refs line up with its files by
    // position, so it keeps only those before the first gap (prune deletes the rest, which download
    // again); any other book can't download, so it keeps every file still there.
    // shortcut: one evicted file re-downloads the rest of a ready book; store each ref's position
    // if evictions turn out to be common.
    function reconcile(record as Record, cached as Dictionary<Number, Boolean>) as Boolean {
        var refs = held(record);
        var kept = [] as Array<Number>;

        for (var i = 0; i < refs.size(); i++) {
            if (cached.hasKey(refs[i])) {
                kept.add(refs[i]);
            } else if ("ready".equals(record["s"])) {
                break;
            }
        }

        if (kept.size() == refs.size()) {
            return false;
        }

        record["r"] = kept;
        return true;
    }

    // Listed books get their record (keeping the files already held); unlisted ones lose theirs,
    // except local-only books, which stay after the listed ones.
    function mirror(books as Array<Dictionary>) as Void {
        var listed = new Array<String>[books.size()];

        for (var i = 0; i < books.size(); i++) {
            var book = books[i];
            var id = book["id"] as String;
            var record = get(id);

            // A new book: the code the watch was waiting on has been used.
            // shortcut: one wait for the newest code, so a second code asked for before the first
            // book was listed stops being waited on here; track each code if people link in bulk.
            if (record == null) {
                Storage.deleteValue(AWAITING_KEY);
            }

            var files = book["n"] as Number;

            // A purged book is listed with no files. Keeping the count the watch knew lets a book
            // it holds in full still read "On watch".
            if (files == 0 && record != null && held(record).size() > 0) {
                files = record["n"] as Number;
            }

            save(id, {
                "t" => book["t"] as String,
                "a" => book["a"] instanceof String ? book["a"] as String : null,
                "s" => book["s"] as String,
                "n" => files,
                "r" => record == null ? [] as Array<Number> : held(record)
            });
            listed[i] = id;
        }

        var gone = removed(ids(), books);

        for (var i = 0; i < gone.size(); i++) {
            var record = get(gone[i]);

            if (record != null && LOCAL.equals(record["s"])) {
                listed.add(gone[i]);
            } else {
                drop(gone[i]);
            }
        }

        Storage.setValue(IDS_KEY, listed as Array<Storage.ValueType>);
    }

    // The ContentRef ids of every file a listed book's record holds.
    function tracked() as Dictionary<Number, Boolean> {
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

        return tracked;
    }

    // Call it when playback starts: the player has let go of the files it had, so a prune that
    // was left for now can run.
    function playerLetGo() as Void {
        inPlayer = null;

        if (Storage.getValue(ORPHANS_KEY) != null) {
            Storage.deleteValue(ORPHANS_KEY);
            prune();
        }
    }

    // Deletes cached files that no book record holds: files of removed books, and any file whose
    // download finished but was never recorded because the app was stopped in between. False
    // when it left that for later, because the book in the player lost its record: deleting the
    // file that is playing crashes the app, so those files wait until playback starts again.
    function prune() as Boolean {
        var playing = inPlayer;

        if (playing != null && get(playing) == null) {
            Storage.setValue(ORPHANS_KEY, true);
            return false;
        }

        var tracked = tracked();

        // Declared non-null, but null when the cache is empty.
        var iterator =
            Media.getContentRefIter({:contentType => Media.CONTENT_TYPE_AUDIO}) as
            Media.ContentRefIterator?;

        if (iterator == null) {
            return true;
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

        return true;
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

    // Adds one file ({id, i chapter index, p part index, b bytes}) to a book's download plan, four
    // arrays [ids, sizes in kB, chapter indexes, part indexes] kept in playback order, so a sync
    // keeps only these of each chapter page. Sizes are in kB, so a book's total fits a Number. An
    // insertion sort, which costs nothing when the server already sends the files in order.
    function insert(plan as Array<Array>, chapter as Dictionary) as Void {
        var index = chapter["i"] as Number;
        var part = chapter["p"] as Number;
        var item = [chapter["id"] as String, (chapter["b"] as Number) / 1024 + 1, index, part];
        var at = plan[0].size();
        var chapters = plan[2] as Array<Number>;
        var parts = plan[3] as Array<Number>;

        for (var k = 0; k < 4; k++) {
            plan[k].add(item[k]);
        }

        while (
            at > 0 &&
            (index < chapters[at - 1] || (index == chapters[at - 1] && part < parts[at - 1]))
        ) {
            for (var k = 0; k < 4; k++) {
                plan[k][at] = plan[k][at - 1];
            }

            at--;
        }

        for (var k = 0; k < 4; k++) {
            plan[k][at] = item[k];
        }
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

    // Whether a listed book still needs a sync: the server is preparing it, or it has files to
    // fetch or to acknowledge.
    function pending(status as String, files as Number, held as Number) as Boolean {
        return status.equals("preparing") || action(status, files, held) != :skip;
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
