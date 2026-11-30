/** Forme (partielle) des réponses SIRI Lite de l'API CTS */

export interface MonitoredCall {
  ExpectedDepartureTime?: string;
  AimedDepartureTime?: string;
  ExpectedArrivalTime?: string;
  AimedArrivalTime?: string;
  /** « cancelled » : passage supprimé (SIRI) */
  DepartureStatus?: string;
  ArrivalStatus?: string;
  Extension?: { IsRealTime?: boolean };
}

export interface MonitoredStopVisit {
  MonitoredVehicleJourney?: {
    PublishedLineName?: string;
    LineRef?: string;
    DestinationName?: string;
    Monitored?: boolean;
    MonitoredCall?: MonitoredCall;
    Extension?: { IsRealTime?: boolean };
  };
}

export interface SiriStopMonitoring {
  ServiceDelivery?: {
    ResponseTimestamp?: string;
    StopMonitoringDelivery?: { Status?: boolean; ErrorCondition?: unknown; ResponseTimestamp?: string; ValidUntil?: string; MonitoredStopVisit?: MonitoredStopVisit[] }[];
  };
}

export interface AnnotatedStopPoint {
  StopPointRef: string;
  StopName: string;
  Location?: { Longitude: number | string; Latitude: number | string };
  Lines?: (string | { LineRef?: string; PublishedLineName?: string })[];
  /** StopCode : code du quai (« 319A »), le même que dans les passages en temps réel */
  Extension?: { StopCode?: string; LogicalStopCode?: string; GtfsStopCode?: string };
}

export interface SiriStopPoints {
  StopPointsDelivery: { AnnotatedStopPointRef?: AnnotatedStopPoint[] };
}

// François SIROUX
