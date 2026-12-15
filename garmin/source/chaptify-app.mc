import Toybox.Application;
import Toybox.Communications;
import Toybox.Lang;
import Toybox.Media;
import Toybox.WatchUi;

class ChaptifyApp extends Application.AudioContentProviderApp {
    function initialize() {
        AudioContentProviderApp.initialize();
    }

    // Required, or the app crashes.
    function getContentDelegate(args as PersistableType) as Media.ContentDelegate {
        return new ContentDelegate();
    }

    // The whole menu lives here; Garmin deprecated the sync configuration view.
    function getPlaybackConfigurationView() as [Views] or [Views, InputDelegates] {
        return MainMenu.create();
    }

    // AppBase's Communications.SyncDelegate, not the deprecated Media.SyncDelegate.
    function getSyncDelegate() as Communications.SyncDelegate? {
        return new SyncDelegate();
    }

    // Still required by the base class, so it shows the same menu.
    function getSyncConfigurationView() as [Views] or [Views, InputDelegates] {
        return MainMenu.create();
    }
}
