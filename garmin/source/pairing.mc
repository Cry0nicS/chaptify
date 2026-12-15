import Toybox.Application;
import Toybox.Lang;
import Toybox.Media;

// Registers the watch, fetches link codes and forgets the watch, which also drops every book.
class Pairing {
    private var _view as StatusView;
    private var _retried as Boolean = false;

    function initialize(view as StatusView) {
        _view = view;
    }

    // Registers first when the watch has no token yet, so registration happens once.
    function addBook() as Void {
        var token = Storage.getValue(WatchApi.TOKEN_KEY) as String?;

        if (token == null) {
            WatchApi.register(method(:onRegistered));
        } else {
            WatchApi.issueLinkCode(token, method(:onLinkCode));
        }
    }

    function onRegistered(responseCode as Number, data as Dictionary or String or Null) as Void {
        var token = WatchApi.parseToken(responseCode, data);

        if (token == null) {
            _view.showError(responseCode);
            return;
        }

        Storage.setValue(WatchApi.TOKEN_KEY, token);
        WatchApi.issueLinkCode(token, method(:onLinkCode));
    }

    function onLinkCode(responseCode as Number, data as Dictionary or String or Null) as Void {
        // The server no longer knows this token (revoked elsewhere, or its database was reset):
        // start over as a fresh device, once.
        if (responseCode == 401 && !_retried) {
            _retried = true;
            Storage.deleteValue(WatchApi.TOKEN_KEY);
            addBook();
            return;
        }

        var linkCode = WatchApi.parseLinkCode(responseCode, data);

        if (linkCode == null) {
            _view.showError(responseCode);
        } else {
            _view.showCode(linkCode);
        }
    }

    function forget() as Void {
        var token = Storage.getValue(WatchApi.TOKEN_KEY) as String?;

        if (token == null) {
            _view.showMessage(Rez.Strings.Forgotten);
        } else {
            WatchApi.revoke(token, method(:onRevoked));
        }
    }

    // Local state is cleared only once the server stops accepting the token (401 means it already
    // had), so a failed request never leaves a live token the watch can no longer revoke.
    function onRevoked(responseCode as Number, data as Dictionary or String or Null) as Void {
        if (responseCode != 200 && responseCode != 401) {
            _view.showError(responseCode);
            return;
        }

        Storage.clearValues();
        Media.resetContentCache();
        _view.showMessage(Rez.Strings.Forgotten);
    }
}
