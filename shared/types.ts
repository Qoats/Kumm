/** Types partagés entre le serveur et l'application */

export type LineId = string;

/** Un arrêt (les quais d'un même arrêt sont regroupés) */
export interface Stop {
  id: string;
  name: string;
  lat: number;
  lon: number;
  /** position sur la carte schématique */
  x: number;
  y: number;
  lines: LineId[];
  /** codes à essayer pour interroger l'API : code de l'arrêt, puis codes des quais */
  refs?: string[];
  /** Codes de quai GTFS acceptés par le service CTS Stop Monitoring. */
  ctsRefs?: string[];
  /** quais de l'arrêt (code StopCode et position) : sert à placer le repère d'une station de tram sur ses quais de tram */
  quays?: { code: string; lat: number; lon: number }[];
  /** gare SNCF (code UIC) : départs des trains TER ; Gare Centrale est reliée à la gare de Strasbourg */
  sncf?: string;
}

/** Prochains passages d'une ligne dans une direction (heures en millisecondes) */
export interface Departure {
  line: LineId;
  dest: string;
  times: number[];
  /** Passages accompagnés d'une heure estimée par la CTS. */
  liveTimes?: number[];
  ctsUpdatedAt?: number;
  /** passages supprimés (heures prévues), si l'exploitant les signale */
  cancelled?: number[];
}

export interface StopDeparture {
  stop: Stop;
  d: Departure;
}

/** Un lieu choisi par l'utilisateur : adresse ou arrêt */
export interface Place {
  label: string;
  lat: number;
  lon: number;
  stop?: Stop;
}

/** Une consigne de marche (« Tournez à gauche sur… ») */
export interface WalkStep {
  text: string;
  type: string;
  modifier?: string;
  /** distance jusqu'à la consigne suivante, en mètres */
  distance: number;
  /** lieu où la consigne s'applique */
  lat: number;
  lon: number;
}

export interface WalkRoute {
  distance: number;
  duration: number;
  /** tracé : [longitude, latitude] */
  coords: [number, number][];
  steps: WalkStep[];
  /** mode de guidage : à pied (défaut) ou à vélo */
  mode?: "walk" | "bike";
}

/** Autres points d'intérêt de la carte (hors arrêts de bus et de tram) */
export type PoiKind = "velhop" | "velopark" | "pr" | "ter";

export interface Poi {
  id: string;
  kind: PoiKind;
  name: string;
  lat: number;
  lon: number;
  /** position sur la carte schématique */
  x: number;
  y: number;
  /** ex. « 212 places libres sur 400 » */
  info?: string;
  updatedAt?: number;
  source?: "cts" | "eurometropole" | "velhop";
}

// François SIROUX
