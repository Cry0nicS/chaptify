import Toybox.Lang;
import Toybox.WatchUi;

// The playback configuration menu, which holds the whole app.
module MainMenu {
    function create() as [Views, InputDelegates] {
        var menu = new WatchUi.Menu2({:title => Rez.Strings.AppName});
        menu.addItem(new WatchUi.MenuItem(Rez.Strings.Books, null, :books, null));
        menu.addItem(new WatchUi.MenuItem(Rez.Strings.AddBook, null, :addBook, null));
        menu.addItem(new WatchUi.MenuItem(Rez.Strings.SyncNow, null, :sync, null));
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

    // Every book in library order, with its status. shortcut: selecting a book does nothing yet;
    // playback (#38) makes it play or remove the book.
    function showBooks() as Void {
        var ids = Library.ids();

        if (ids.size() == 0) {
            var view = new StatusView();
            view.showMessage(Rez.Strings.NoBooks);
            WatchUi.pushView(view, null, WatchUi.SLIDE_LEFT);
            return;
        }

        var menu = new WatchUi.Menu2({:title => Rez.Strings.Books});

        for (var i = 0; i < ids.size(); i++) {
            var record = Library.get(ids[i]);

            if (record != null) {
                var status = Library.describe(
                    record["s"] as String,
                    record["n"] as Number,
                    Library.held(record).size()
                );
                menu.addItem(new WatchUi.MenuItem(record["t"] as String, status, ids[i], null));
            }
        }

        WatchUi.pushView(menu, new WatchUi.Menu2InputDelegate(), WatchUi.SLIDE_LEFT);
    }
}

class MainMenuDelegate extends WatchUi.Menu2InputDelegate {
    function initialize() {
        Menu2InputDelegate.initialize();
    }

    function onSelect(item as MenuItem) as Void {
        var id = item.getId();

        if (id == :books) {
            MainMenu.showBooks();
        } else if (id == :addBook) {
            MainMenu.run(:addBook);
        } else if (id == :sync) {
            SyncDelegate.request();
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
