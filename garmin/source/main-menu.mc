import Toybox.Lang;
import Toybox.WatchUi;

// The playback configuration menu. Later tickets add Books and Sync now here.
module MainMenu {
    function create() as [Views, InputDelegates] {
        var menu = new WatchUi.Menu2({:title => Rez.Strings.AppName});
        menu.addItem(new WatchUi.MenuItem(Rez.Strings.AddBook, null, :addBook, null));
        menu.addItem(new WatchUi.MenuItem(Rez.Strings.ForgetWatch, null, :forget, null));

        return [menu, new MainMenuDelegate()];
    }

    // Shows the status screen and starts a pairing action on it.
    function run(action as Symbol) as Void {
        var view = new StatusView();
        WatchUi.pushView(view, null, WatchUi.SLIDE_LEFT);
        var pairing = new Pairing(view);

        if (action == :addBook) {
            pairing.addBook();
        } else {
            pairing.forget();
        }
    }
}

class MainMenuDelegate extends WatchUi.Menu2InputDelegate {
    function initialize() {
        Menu2InputDelegate.initialize();
    }

    function onSelect(item as MenuItem) as Void {
        if (item.getId() == :addBook) {
            MainMenu.run(:addBook);
        } else {
            WatchUi.pushView(
                new WatchUi.Confirmation(WatchUi.loadResource(Rez.Strings.ForgetConfirm) as String),
                new ForgetConfirmDelegate(),
                WatchUi.SLIDE_IMMEDIATE
            );
        }
    }
}

class ForgetConfirmDelegate extends WatchUi.ConfirmationDelegate {
    function initialize() {
        ConfirmationDelegate.initialize();
    }

    function onResponse(response as Confirm) as Boolean {
        if (response == WatchUi.CONFIRM_YES) {
            MainMenu.run(:forget);
        }

        return true;
    }
}
