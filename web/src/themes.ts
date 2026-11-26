export type Theme = "auto" | "light" | "sand" | "dark" | "ocean" | "night" | "contrast";
export type Accent = "green" | "teal" | "blue" | "purple" | "red";

/** Forme de l'interface : arrondis, ombres, densité, en-têtes (voir style.css, data-ui) */
export type Ui = "elsass" | "ios" | "papier" | "kumm" | "epure" | "bulles" | "compact";

export interface Prefs { theme: Theme; accent: Accent; ui: Ui; darkMap: boolean; /** itinéraires sans escaliers (ascenseurs, rampes) */ stepFree?: boolean; v?: number }
export const DEFAULT_PREFS: Prefs = { theme: "auto", accent: "green", ui: "elsass", darkMap: true };

export const THEME_GROUPS: { label: string; themes: { id: Theme; label: string; swatch: string }[] }[] = [
  { label: "Système", themes: [{ id: "auto", label: "Automatique", swatch: "linear-gradient(135deg,#F2F6F3 50%,#0D1612 50%)" }] },
  { label: "Clairs", themes: [
    { id: "light", label: "Menthe", swatch: "#F2F6F3" },
    { id: "sand", label: "Sable", swatch: "#F5EFE4" }
  ] },
  { label: "Sombres", themes: [
    { id: "dark", label: "Forêt", swatch: "#0D1612" },
    { id: "ocean", label: "Océan", swatch: "#0A1222" },
    { id: "night", label: "Nuit", swatch: "#000000" }
  ] },
  { label: "Accessibilité", themes: [{ id: "contrast", label: "Contraste élevé", swatch: "linear-gradient(135deg,#000 50%,#fff 50%)" }] }
];
export const THEMES = THEME_GROUPS.flatMap(group => group.themes);

/** Couleurs principales proposées */
export const ACCENTS: { id: Accent; label: string; color: string }[] = [
  { id: "green",  label: "Vert",      color: "#1A8455" },
  { id: "teal",   label: "Turquoise", color: "#0C8C95" },
  { id: "blue",   label: "Bleu",      color: "#2563C9" },
  { id: "purple", label: "Violet",    color: "#7B47C8" },
  { id: "red",    label: "Rouge", color: "#C8333B" }
];

/** Formes d'interface proposées */
export const UIS: { id: Ui; label: string; hint: string }[] = [
  { id: "elsass",  label: "Alsace",  hint: "Accueil illustré" },
  { id: "ios",     label: "Plans",   hint: "Listes et cartes espacées" },
  { id: "papier",  label: "Papier",  hint: "Fiche horaire imprimée" },
  { id: "kumm",    label: "Kumm classique", hint: "Tuiles et en-têtes colorés" },
  { id: "epure",   label: "Épuré",   hint: "Contours fins, en-tête uni" },
  { id: "bulles",  label: "Bulles",  hint: "Cartes très arrondies" },
  { id: "compact", label: "Compact", hint: "Informations plus serrées" }
];

export function accentLabel(accent: Accent, prefs: Prefs): string {
  if (accent === "green" && prefs.theme === "auto" && ["elsass", "ios", "papier"].includes(prefs.ui)) return "Couleur du style";
  return ACCENTS.find(a => a.id === accent)?.label ?? "";
}

/** Fond clair ou sombre de chaque thème (le reste du style en découle), et sa palette propre */
const SCHEME: Record<Exclude<Theme, "auto">, "light" | "dark" | "contrast"> = { light: "light", sand: "light", dark: "dark", ocean: "dark", night: "dark", contrast: "contrast" };

export function loadPrefs(): Prefs {
  try {
    const p = JSON.parse(localStorage.getItem("prefs") ?? "{}") as Partial<Prefs>;
    return {
      theme: THEMES.some(t => t.id === p.theme) ? (p.theme as Theme) : DEFAULT_PREFS.theme,
      accent: ACCENTS.some(a => a.id === p.accent) ? (p.accent as Accent) : DEFAULT_PREFS.accent,
      // réglages d'avant la forme « Alsace » (v < 5) : on passe une fois à la nouvelle interface, le reste est gardé
      ui: (p.v ?? 0) >= 5 && UIS.some(u => u.id === p.ui) ? (p.ui as Ui) : DEFAULT_PREFS.ui,
      darkMap: (p.v ?? 0) >= 2 && typeof p.darkMap === "boolean" ? p.darkMap : DEFAULT_PREFS.darkMap
    };
  } catch { return { ...DEFAULT_PREFS }; }
}

export function savePrefs(p: Prefs): void {
  try { localStorage.setItem("prefs", JSON.stringify({ ...p, v: 5 })); } catch { /* stockage indisponible */ }
}

const dark = (): boolean => typeof matchMedia !== "undefined" && matchMedia("(prefers-color-scheme: dark)").matches;

/** Applique les réglages à la page : tout le style en découle (voir style.css) */
export function applyTheme(p: Prefs): void {
  const r = document.documentElement;
  r.dataset.scheme = p.theme === "auto" ? (dark() ? "dark" : "light") : SCHEME[p.theme];
  r.dataset.palette = p.theme === "auto" ? "" : p.theme;
  r.dataset.accent = p.accent;
  r.dataset.ui = p.ui;
  r.dataset.mapdark = p.darkMap ? "1" : "0";
  // couleur de la barre du navigateur sur téléphone
  const head = getComputedStyle(r).getPropertyValue("--head-a").trim();
  if (head) document.querySelector('meta[name="theme-color"]')?.setAttribute("content", head);
}

/** Couleurs de chaque thème et de chaque couleur principale, pour les aperçus de l'écran Apparence (mêmes valeurs que style.css) */
export interface Tokens { bg: string; card: string; ink: string; mute: string; line: string; chip: string; dark: boolean; head?: [string, string] }
export const THEME_TOKENS: Record<Exclude<Theme, "auto">, Tokens> = {
  light:    { bg: "#F2F6F3", card: "#FFFFFF", ink: "#15201B", mute: "#5F6E66", line: "#E0E8E2", chip: "#E7EEE9", dark: false },
  sand:     { bg: "#F5EFE4", card: "#FFFCF6", ink: "#2B2218", mute: "#7A6A58", line: "#E8DDCC", chip: "#EEE5D5", dark: false },
  dark:     { bg: "#0D1612", card: "#15211B", ink: "#E8F1EC", mute: "#8FA298", line: "#22312A", chip: "#1C2A23", dark: true },
  ocean:    { bg: "#0A1222", card: "#111C31", ink: "#E6EEFA", mute: "#8C9BB5", line: "#1D2A42", chip: "#18253D", dark: true, head: ["#0F2244", "#173563"] },
  night:    { bg: "#000000", card: "#0F0F11", ink: "#F2F2F2", mute: "#9A9AA0", line: "#1C1C20", chip: "#1A1A1D", dark: true, head: ["#0F0F11", "#16161A"] },
  contrast: { bg: "#000000", card: "#0A0A0A", ink: "#FFFFFF", mute: "#E6E6E6", line: "#FFFFFF", chip: "#1A1A1A", dark: true, head: ["#000000", "#000000"] }
};
/** [couleur, en-tête début, en-tête fin, fond doux] en clair puis en sombre */
export const ACCENT_TOKENS: Record<Accent, { light: [string, string, string, string]; dark: [string, string, string, string] }> = {
  green:  { light: ["#1A8455", "#136A45", "#1C8A5A", "#DDF2E8"], dark: ["#4ED39B", "#0E3A2A", "#17382B", "#17382B"] },
  teal:   { light: ["#0C8C95", "#096A71", "#0C8C95", "#D7F0F2"], dark: ["#3DD0D8", "#0B3A3E", "#143A3D", "#143A3D"] },
  blue:   { light: ["#2563C9", "#1B4A9C", "#2563C9", "#DFE9FB"], dark: ["#74A6FF", "#13305F", "#172C4F", "#172C4F"] },
  purple: { light: ["#7B47C8", "#5C33A2", "#7B47C8", "#EBE0F8"], dark: ["#B791FF", "#35205F", "#2A2046", "#2A2046"] },
  red:    { light: ["#C8333B", "#A2262D", "#C8333B", "#F9E1E2"], dark: ["#FF7077", "#4B1A1D", "#3A1F21", "#3A1F21"] }
};

export const accentColor = (): string => getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#1C8A5A";
