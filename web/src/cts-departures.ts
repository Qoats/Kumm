import type { SiriStopMonitoring } from "../../shared/cts-api";
import type { Departure } from "../../shared/types";

/** null signifie que la réponse ne fournit aucun passage CTS exploitable. */
export function parseCtsDepartures(data: SiriStopMonitoring, now: number): Departure[] | null {
  const deliveries = data?.ServiceDelivery?.StopMonitoringDelivery;
  if (!Array.isArray(deliveries) || !deliveries.length) return null;
  const rows = new Map<string, Departure>();
  for (const delivery of deliveries) {
    if (!delivery || delivery.Status === false || delivery.ErrorCondition || Date.parse(delivery.ValidUntil ?? "") <= now) return null;
    const visits = delivery.MonitoredStopVisit;
    if (!Array.isArray(visits)) continue;
    const updatedAt = Date.parse(delivery.ResponseTimestamp ?? data.ServiceDelivery?.ResponseTimestamp ?? "");
    for (const visit of visits) {
      const journey = visit?.MonitoredVehicleJourney;
      const call = journey?.MonitoredCall;
      const line = journey?.PublishedLineName || journey?.LineRef;
      if (!line || !call) continue;
      const dest = journey.DestinationName ?? "";
      const cancelled = /cancel/i.test(call.DepartureStatus ?? "") || /cancel/i.test(call.ArrivalStatus ?? "");
      const planned = Date.parse(call.AimedDepartureTime ?? call.AimedArrivalTime ?? "");
      const expected = Date.parse(call.ExpectedDepartureTime ?? call.ExpectedArrivalTime ?? "");
      const monitored = call.Extension?.IsRealTime ?? journey.Extension?.IsRealTime ?? journey.Monitored;
      const floor = now - 30_000;
      const time = !cancelled && monitored === true && expected >= floor ? expected : planned >= floor ? planned : expected;
      if (!(time >= floor)) continue;
      const key = line + "|" + dest;
      const row = rows.get(key) ?? { line, dest, times: [] };
      if (Number.isFinite(updatedAt)) row.ctsUpdatedAt = Math.max(row.ctsUpdatedAt ?? 0, updatedAt);
      if (cancelled) (row.cancelled ??= []).push(time);
      else {
        row.times.push(time);
        if (monitored === true && time === expected) (row.liveTimes ??= []).push(time);
      }
      rows.set(key, row);
    }
  }
  if (!rows.size) return null;
  const sorted = (times: number[]) => [...new Set(times)].sort((a, b) => a - b);
  return [...rows.values()].map(row => ({
    ...row,
    times: sorted(row.times),
    liveTimes: row.liveTimes && sorted(row.liveTimes),
    cancelled: row.cancelled && sorted(row.cancelled)
  }));
}

// François SIROUX
