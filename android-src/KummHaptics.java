package fr.kumm.app;

import android.view.HapticFeedbackConstants;
import android.webkit.WebView;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "KummHaptics")
public class KummHaptics extends Plugin {
    @PluginMethod
    public void tap(PluginCall call) {
        WebView view = getBridge().getWebView();
        view.post(() -> {
            view.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY);
            call.resolve();
        });
    }
}

// François SIROUX
