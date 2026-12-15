import Toybox.Lang;
import Toybox.Media;

// shortcut: an empty library that plays nothing; playback (#38) replaces it with the book iterator.
class ContentDelegate extends Media.ContentDelegate {
    function initialize() {
        Media.ContentDelegate.initialize();
    }

    function getContentIterator() as Media.ContentIterator? {
        return new ContentIterator();
    }
}

class ContentIterator extends Media.ContentIterator {
    function initialize() {
        Media.ContentIterator.initialize();
    }

    function canSkip() as Boolean {
        return false;
    }

    function get() as Media.Content? {
        return null;
    }

    function getPlaybackProfile() as Media.PlaybackProfile? {
        var profile = new Media.PlaybackProfile();
        profile.playbackControls = [Media.PLAYBACK_CONTROL_PLAYBACK];
        return profile;
    }

    function next() as Media.Content? {
        return null;
    }

    function peekNext() as Media.Content? {
        return null;
    }

    function peekPrevious() as Media.Content? {
        return null;
    }

    function previous() as Media.Content? {
        return null;
    }

    function shuffling() as Boolean {
        return false;
    }
}
