import Toybox.Lang;
import Toybox.Media;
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

    // Shows the status screen and starts a server action on it.
    function run(action as Symbol, bookId as String?) as Void {
        var view = new StatusView();
        WatchUi.pushView(view, null, WatchUi.SLIDE_LEFT);
        var pairing = new Pairing(view);

        if (action == :addBook) {
            pairing.addBook();
        } else if (action == :remove) {
            pairing.removeBook(bookId as String);
        } else {
            pairing.forget();
        }
    }

    function showMessage(message as ResourceId) as Void {
        var view = new StatusView();
        view.showMessage(message);
        WatchUi.pushView(view, null, WatchUi.SLIDE_LEFT);
    }

    // Every book in library order, with its status; picking one offers Play and Remove.
    function showBooks() as Void {
        var ids = Library.ids();

        if (ids.size() == 0) {
            showMessage(Rez.Strings.NoBooks);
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

        WatchUi.pushView(menu, new BooksMenuDelegate(), WatchUi.SLIDE_LEFT);
    }

    // Play only once the book has a file on the watch; Remove always.
    function showBook(id as String) as Void {
        var record = Library.get(id);

        if (record == null) {
            return;
        }

        var menu = new WatchUi.Menu2({:title => record["t"] as String});

        if (Library.held(record).size() > 0) {
            menu.addItem(new WatchUi.MenuItem(Rez.Strings.Play, null, :play, null));
        }

        menu.addItem(new WatchUi.MenuItem(Rez.Strings.Remove, null, :remove, null));
        WatchUi.pushView(menu, new BookMenuDelegate(id), WatchUi.SLIDE_LEFT);
    }
}

class BooksMenuDelegate extends WatchUi.Menu2InputDelegate {
    function initialize() {
        Menu2InputDelegate.initialize();
    }

    function onSelect(item as MenuItem) as Void {
        MainMenu.showBook(item.getId() as String);
    }
}

class BookMenuDelegate extends WatchUi.Menu2InputDelegate {
    private var _id as String;

    function initialize(id as String) {
        Menu2InputDelegate.initialize();
        _id = id;
    }

    function onSelect(item as MenuItem) as Void {
        if (item.getId() == :play) {
            Library.play(_id);
            Media.startPlayback(null);
        } else {
            WatchUi.pushView(
                new WatchUi.Confirmation(WatchUi.loadResource(Rez.Strings.RemoveConfirm) as String),
                new RemoveConfirmDelegate(_id),
                WatchUi.SLIDE_IMMEDIATE
            );
        }
    }
}

class RemoveConfirmDelegate extends WatchUi.ConfirmationDelegate {
    private var _id as String;

    function initialize(id as String) {
        ConfirmationDelegate.initialize();
        _id = id;
    }

    function onResponse(response as Confirm) as Boolean {
        if (response == WatchUi.CONFIRM_YES) {
            MainMenu.run(:remove, _id);
        }

        return true;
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
            MainMenu.run(:addBook, null);
        } else if (id == :sync) {
            if (!SyncDelegate.request()) {
                MainMenu.showMessage(Rez.Strings.NothingToSync);
            }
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
            MainMenu.run(:forget, null);
        }

        return true;
    }
}
