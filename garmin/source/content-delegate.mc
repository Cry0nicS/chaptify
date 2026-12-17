import Toybox.Lang;
import Toybox.Media;

// Plays the chosen book (Library.playing) and saves where it was left from the player's events.
class ContentDelegate extends Media.ContentDelegate {
    private var _iterator as ContentIterator;

    function initialize() {
        Media.ContentDelegate.initialize();
        _iterator = new ContentIterator();
    }

    function getContentIterator() as Media.ContentIterator? {
        return _iterator;
    }

    function resetContentIterator() as Media.ContentIterator? {
        _iterator = new ContentIterator();
        return _iterator;
    }

    function onSong(
        contentRefId as Object,
        songEvent as Media.SongEvent,
        playbackPosition as Number or Media.PlaybackPosition
    ) as Void {
        _iterator.onSong(contentRefId, songEvent, playbackPosition as Number);
    }
}

// The held files of one book in playback order. It owns next and previous, and saves the book's
// spot on every move, so a restart resumes there.
class ContentIterator extends Media.ContentIterator {
    private var _id as String?;
    private var _title as String = "";
    private var _refs as Array<Number> = [];
    private var _index as Number = 0;
    private var _seconds as Number = 0;

    function initialize() {
        Media.ContentIterator.initialize();
        var id = Library.playing();
        _id = id;
        Library.inPlayer = id;

        if (id != null) {
            var record = Library.get(id) as Library.Record;
            _title = record["t"] as String;
            _refs = Library.held(record);
            var start = Playback.start(Library.resume(id), _refs.size());
            _index = start[0];
            _seconds = start[1];
        }
    }

    function onSong(refId as Object, event as Media.SongEvent, position as Number) as Void {
        var id = _id;

        if (id == null) {
            return;
        }

        var saved = Playback.track([_index, _seconds], _refs.indexOf(refId), event, position);

        if (saved != null) {
            Library.saveResume(id, saved);

            // COMPLETE saves the next file, but the player still moves there with next().
            if (saved[0] == _index) {
                _seconds = saved[1];
            }
        }
    }

    function canSkip() as Boolean {
        return true;
    }

    function get() as Media.Content? {
        return _refs.size() == 0 ? null : content(_index, _seconds);
    }

    function getPlaybackProfile() as Media.PlaybackProfile? {
        var profile = new Media.PlaybackProfile();
        profile.playbackControls = [
            Media.PLAYBACK_CONTROL_SKIP_BACKWARD,
            Media.PLAYBACK_CONTROL_PREVIOUS,
            Media.PLAYBACK_CONTROL_PLAYBACK,
            Media.PLAYBACK_CONTROL_NEXT,
            Media.PLAYBACK_CONTROL_SKIP_FORWARD
        ];
        // Back within 5 s of a file's start goes to the previous chapter, later restarts it.
        profile.skipPreviousThreshold = 5;
        return profile;
    }

    function next() as Media.Content? {
        return move(1);
    }

    function previous() as Media.Content? {
        return move(-1);
    }

    function peekNext() as Media.Content? {
        return peek(1);
    }

    function peekPrevious() as Media.Content? {
        return peek(-1);
    }

    function shuffling() as Boolean {
        return false;
    }

    private function move(delta as Number) as Media.Content? {
        var to = Playback.step(_index, _refs.size(), delta);

        if (to == null) {
            return null;
        }

        _index = to;
        _seconds = 0;
        Library.saveResume(_id as String, [_index, _seconds]);
        return content(_index, 0);
    }

    private function peek(delta as Number) as Media.Content? {
        var to = Playback.step(_index, _refs.size(), delta);

        return to == null ? null : content(to, 0);
    }

    // The file with its own tags (the chapter title), and the book title as the artist, the line
    // the player shows under the title. Null once the file is deleted (its book was removed while
    // the player still held this iterator): declared non-null, the cache answers null for it.
    private function content(index as Number, seconds as Number) as Media.Content? {
        var ref = new Media.ContentRef(_refs[index], Media.CONTENT_TYPE_AUDIO);
        var cached = Media.getCachedContentObj(ref) as Media.Content?;

        if (cached == null) {
            return null;
        }

        var metadata = cached.getMetadata();
        metadata.artist = _title;

        return new Media.ActiveContent(ref, metadata, seconds);
    }
}
