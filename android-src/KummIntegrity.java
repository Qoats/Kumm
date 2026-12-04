package fr.kumm.app;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.android.play.core.integrity.IntegrityManagerFactory;
import com.google.android.play.core.integrity.StandardIntegrityManager;

/** Pont facultatif : le jeton chiffré doit être vérifié par le serveur, jamais par l'appareil. */
@CapacitorPlugin(name = "KummIntegrity")
public class KummIntegrity extends Plugin {
    private StandardIntegrityManager.StandardIntegrityTokenProvider provider;
    private String project;

    @PluginMethod
    public void prepare(PluginCall call) {
        String number = call.getString("cloudProjectNumber", "");
        if (!number.matches("[1-9][0-9]{0,18}")) { call.reject("Numéro de projet Cloud invalide", "CONFIG"); return; }
        final long value;
        try { value = Long.parseLong(number); }
        catch (NumberFormatException e) { call.reject("Numéro de projet Cloud invalide", "CONFIG"); return; }
        if (provider != null && number.equals(project)) { call.resolve(); return; }
        provider = null;
        project = null;
        IntegrityManagerFactory.createStandard(getContext()).prepareIntegrityToken(
            StandardIntegrityManager.PrepareIntegrityTokenRequest.builder().setCloudProjectNumber(value).build()
        ).addOnSuccessListener(result -> {
            provider = result;
            project = number;
            call.resolve();
        }).addOnFailureListener(error -> call.reject("Préparation Play Integrity impossible", "INTEGRITY_PREPARE", error));
    }

    @PluginMethod
    public void requestToken(PluginCall call) {
        String hash = call.getString("requestHash", "");
        if (!hash.matches("[A-Za-z0-9_-]{43}")) { call.reject("Empreinte de requête invalide", "CONFIG"); return; }
        StandardIntegrityManager.StandardIntegrityTokenProvider current = provider;
        if (current == null) { call.reject("Play Integrity non initialisé", "NOT_PREPARED"); return; }
        current.request(StandardIntegrityManager.StandardIntegrityTokenRequest.builder().setRequestHash(hash).build())
            .addOnSuccessListener(result -> {
                JSObject response = new JSObject();
                response.put("token", result.token());
                call.resolve(response);
            }).addOnFailureListener(error -> {
                provider = null; project = null;
                call.reject("Preuve Play Integrity indisponible", "INTEGRITY_TOKEN", error);
            });
    }
}
