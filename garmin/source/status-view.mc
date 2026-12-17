import Toybox.Graphics;
import Toybox.Lang;
import Toybox.Time;
import Toybox.WatchUi;

// One screen for a pairing action: a working note, then a link code, a message or an error.
class StatusView extends WatchUi.View {
    private var _code as String = "";
    private var _text as String;

    function initialize() {
        View.initialize();
        _text = WatchUi.loadResource(Rez.Strings.Working) as String;
    }

    function showCode(linkCode as WatchApi.LinkCode) as Void {
        _code = linkCode[:code] as String;
        var expires = WatchApi.formatTime(linkCode[:expiresAt] as Moment);
        _text =
            WatchUi.loadResource(Rez.Strings.CodeHint) +
            "\n" +
            Lang.format(WatchUi.loadResource(Rez.Strings.Expires) as String, [expires]);
        WatchUi.requestUpdate();
    }

    function showMessage(message as ResourceId) as Void {
        _code = "";
        _text = WatchUi.loadResource(message) as String;
        WatchUi.requestUpdate();
    }

    // The code is shown so a report from a user can be matched to a cause.
    function showError(responseCode as Number) as Void {
        showMessage(WatchApi.errorMessage(responseCode, false));
        _text += "\n(" + responseCode + ")";
    }

    function onUpdate(dc as Dc) as Void {
        var x = dc.getWidth() / 2;
        var y = dc.getHeight() / 2;
        var centered = Graphics.TEXT_JUSTIFY_CENTER | Graphics.TEXT_JUSTIFY_VCENTER;
        dc.setColor(Graphics.COLOR_WHITE, Graphics.COLOR_BLACK);
        dc.clear();

        if (_code.length() == 0) {
            dc.drawText(x, y, Graphics.FONT_SMALL, _text, centered);
            return;
        }

        dc.drawText(x, y, Graphics.FONT_LARGE, _code, centered);
        y += dc.getFontHeight(Graphics.FONT_LARGE) / 2;
        dc.drawText(x, y, Graphics.FONT_XTINY, _text, Graphics.TEXT_JUSTIFY_CENTER);
    }
}
