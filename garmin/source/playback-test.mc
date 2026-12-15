import Toybox.Lang;
import Toybox.Media;
import Toybox.Test;

(:test)
function stepMovesBetweenFilesAndStopsAtTheBookEdges(logger as Logger) as Boolean {
    Test.assertEqual(1, Playback.step(0, 3, 1));
    Test.assertEqual(2, Playback.step(1, 3, 1));
    Test.assertEqual(1, Playback.step(2, 3, -1));
    // Nothing after the last file or before the first.
    Test.assert(Playback.step(2, 3, 1) == null);
    Test.assert(Playback.step(0, 3, -1) == null);
    Test.assert(Playback.step(0, 1, 1) == null);
    return true;
}

(:test)
function startResumesTheSavedFileAndSecond(logger as Logger) as Boolean {
    var start = Playback.start([2, 754], 5);
    Test.assertEqual(2, start[0]);
    Test.assertEqual(754, start[1]);
    // Never played: the first file from the beginning.
    start = Playback.start(null, 5);
    Test.assertEqual(0, start[0]);
    Test.assertEqual(0, start[1]);
    // Finished (the last file completed): start over.
    start = Playback.start([5, 0], 5);
    Test.assertEqual(0, start[0]);
    Test.assertEqual(0, start[1]);
    return true;
}

(:test)
function trackSavesTheSecondAPauseOrStopReports(logger as Logger) as Boolean {
    var saved = Playback.track([2, 0], 2, Media.SONG_EVENT_PAUSE, 754) as Playback.Resume;
    Test.assertEqual(2, saved[0]);
    Test.assertEqual(754, saved[1]);
    saved = Playback.track([2, 754], 2, Media.SONG_EVENT_STOP, 760) as Playback.Resume;
    Test.assertEqual(760, saved[1]);
    saved = Playback.track([2, 760], 2, Media.SONG_EVENT_SKIP_FORWARD, 790) as Playback.Resume;
    Test.assertEqual(790, saved[1]);
    return true;
}

(:test)
function trackMovesToTheNextFileWhenOneCompletes(logger as Logger) as Boolean {
    var saved = Playback.track([2, 754], 2, Media.SONG_EVENT_COMPLETE, 3600) as Playback.Resume;
    Test.assertEqual(3, saved[0]);
    Test.assertEqual(0, saved[1]);
    return true;
}

(:test)
function trackIgnoresEventsThatWouldLoseTheSpot(logger as Logger) as Boolean {
    // START reports position 0 even when the file resumes mid-way.
    Test.assert(Playback.track([2, 754], 2, Media.SONG_EVENT_START, 0) == null);
    // Next and previous are recorded by the iterator as it moves.
    Test.assert(Playback.track([2, 754], 2, Media.SONG_EVENT_SKIP_NEXT, 800) == null);
    Test.assert(Playback.track([2, 754], 2, Media.SONG_EVENT_SKIP_PREVIOUS, 1) == null);
    // A late event for a file the book already moved past.
    Test.assert(Playback.track([3, 0], 2, Media.SONG_EVENT_STOP, 3600) == null);
    // A file that isn't one of this book's.
    Test.assert(Playback.track([3, 0], -1, Media.SONG_EVENT_PAUSE, 12) == null);
    return true;
}
