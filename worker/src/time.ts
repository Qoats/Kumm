/** Heure locale de Strasbourg (Europe/Paris) : jour, type de jour, créneau d'une demi-heure. */

const parts = new Intl.DateTimeFormat("en-US", {
  timeZone: "Europe/Paris",
  weekday: "short",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const DOW: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export interface ParisTime {
  /** 0 = dimanche … 6 = samedi */
  dow: number;
  /** « AAAAMMJJ » en heure de Strasbourg */
  ymd: string;
  /** créneau d'une demi-heure depuis minuit (0 à 47) */
  slot: number;
  hour: number;
  minute: number;
  month: number;
  year: number;
}

export function parisTime(t: number): ParisTime {
  const p: Record<string, string> = {};
  for (const x of parts.formatToParts(new Date(t))) p[x.type] = x.value;
  const year = Number(p.year), month = Number(p.month);
  const hour = Number(p.hour) % 24, minute = Number(p.minute);
  const d = new Date(t);
  return {
    dow: DOW[p.weekday] ?? d.getUTCDay(),
    ymd: `${p.year}${p.month}${p.day}`,
    slot: hour * 2 + (minute >= 30 ? 1 : 0),
    hour,
    minute,
    month,
    year,
  };
}

/** Type de jour : semaine (W), samedi (S), dimanche (D) */
export const dayType = (dow: number): string => (dow === 0 ? "D" : dow === 6 ? "S" : "W");

/** Plages : nuit, pointe du matin (6 h - 9 h 30), journée, pointe du soir (16 h - 19 h 30), soirée */
export const band = (slot: number): string => (slot < 12 ? "n" : slot < 19 ? "pm" : slot < 32 ? "j" : slot < 39 ? "ps" : "s");
