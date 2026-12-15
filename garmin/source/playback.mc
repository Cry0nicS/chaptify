import Toybox.Lang;
import Toybox.Media;

// Where a book is: which of its held files plays and from which second.
module Playback {
    // [file index, seconds into that file].
    typedef Resume as Array<Number>;

    // Where a book of `count` held files starts: its saved spot, or the beginning when it was
    // never played or every file has been played through.
    function start(resume as Resume?, count as Number) as Resume {
        return resume != null && resume[0] < count ? resume : [0, 0];
    }

    // The spot to save after an onSong event for file `index` at `position` seconds, or null to
    // keep the saved one. Events for any file but the current one are late (some firmware sends
    // a trailing stop after a skip) and ignored. START reports 0 even when resuming mid-file, and
    // next and previous are saved by the iterator as it moves, so neither overwrites the spot.
    function track(
        resume as Resume,
        index as Number,
        event as Media.SongEvent,
        position as Number
    ) as Resume? {
        if (index != resume[0]) {
            return null;
        }

        if (event == Media.SONG_EVENT_COMPLETE) {
            return [index + 1, 0];
        }

        if (
            event == Media.SONG_EVENT_START ||
            event == Media.SONG_EVENT_SKIP_NEXT ||
            event == Media.SONG_EVENT_SKIP_PREVIOUS
        ) {
            return null;
        }

        return [index, position];
    }

    // The file `delta` places from `index` in a book of `count` files, or null past either edge.
    function step(index as Number, count as Number, delta as Number) as Number? {
        var to = index + delta;

        return to >= 0 && to < count ? to : null;
    }
}
