/** Variables et secrets du Worker (voir wrangler.jsonc et .dev.vars.example). */
export interface Env {
  RELAY: DurableObjectNamespace;

  CTS_MODE?: string;
  CTS_TOKEN?: string;
  CTS_TRAFFIC?: string;
  CTS_BASE?: string;
  CTS_ROOT?: string;
  CTS_REQUESTOR?: string;
  ET_POLL_S?: string;
  STALE_REALTIME_S?: string;
  RATE_LIMIT_PER_MIN?: string;
  CTS_BUDGET_PER_MIN?: string;
  CORS_ORIGINS?: string;
  GEO_USER_AGENT?: string;
  GEO_ADDRESS_BASE?: string;
  GEO_WALK_BASE?: string;
  GEO_BIKE_BASE?: string;
  TRANSIT_BASE?: string;
  WEATHER_URL?: string;
  VELHOP_INFO?: string;
  VELHOP_STATUS?: string;
  OCCUPATION_URL?: string;
  MIN_APP_VERSION?: string;
  APP_VERSION?: string;

  /* Play Integrity (secret : PLAY_INTEGRITY_SERVICE_ACCOUNT via « wrangler secret put », le reste en variables) */
  PLAY_INTEGRITY_SERVICE_ACCOUNT?: string;
  PLAY_INTEGRITY_PACKAGE?: string;
  PLAY_INTEGRITY_CERT_SHA256?: string;
  PLAY_INTEGRITY_ACCEPT_BASIC?: string;
  INTEGRITY_REQUIRED?: string;
  INTEGRITY_SESSION_S?: string;

  /** Clé de compte de service Firebase (secret) : notifications push des alertes trafic et de passage */
  FCM_SERVICE_ACCOUNT?: string;
}
