import * as L from "leaflet";
import boundary from "../../data/eurometropole.json";

const rings = boundary.rings as L.LatLngTuple[][];
export const islandBounds = L.latLngBounds(rings.flat());
const returnBounds = islandBounds.pad(0.18);

/** Motif de nuage (unité du motif de 600 × 456) */
const cloud = "M0 22h7V15h10V8h11V3h16v6h12v8h12v6h9v12H0z";
const WATER_W = 72, WATER_H = 52, CLOUD_W = 600, CLOUD_H = 456;
/** Barres des vagues (mêmes tracés que les anciens motifs SVG) */
const WAVE_SHADOW = "M8 16h24v3H8zM13 13h11v3H13zM44 38h21v3H44zM49 35h9v3h-9zM-22 38h21v3h-21zM80 16h24v3H80z";
const WAVE_CREST = "M12 12h14v2H12zM9 14h6v2H9zM48 34h12v2H48zM45 36h5v2h-5zM84 12h14v2H84zM81 14h6v2H81z";
const WAVE_GLINTS = "M50 9h6v2h-6zM17 37h7v2h-7zM33 25h5v2h-5zM66 20h4v2h-4z";
/* 4 pas en avant puis 4 en arrière, toutes les 600 ms (comme l'ancienne animation steps(4) alternate) */
const WAVE_FRAMES = 8, FRAME_MS = 600;
const WAVE_DX = [-3, -1, 1, 3, 5, 3, 1, -1], WAVE_DY = [1, 1, 0, 0, -1, 0, 0, 1];

/* Point dans l'île : test sur les 540 points du contour, mémorisé (arrêts, P+R et véhicules reviennent souvent au même
   endroit ; on arrondit au mètre). Évite de refaire ~500 tests à chaque arrêt visible et à chaque véhicule. */
const insideCache = new Map<string, boolean>();
export function onIsland(lat: number, lon: number): boolean {
  const key = Math.round(lat * 1e5) + "," + Math.round(lon * 1e5);
  const hit = insideCache.get(key);
  if (hit !== undefined) return hit;
  let inside = false;
  if (islandBounds.contains([lat, lon])) {
    for (const ring of rings) {
      for (let i = 1; i < ring.length; i++) {
        const [aLat, aLon] = ring[i - 1], [bLat, bLon] = ring[i];
        if ((aLat > lat) !== (bLat > lat) && lon < aLon + (bLon - aLon) * (lat - aLat) / (bLat - aLat)) inside = !inside;
      }
    }
  }
  if (insideCache.size > 8000) insideCache.clear();
  insideCache.set(key, inside);
  return inside;
}

interface Palette { sea: string; wave: string; crest: string; coast: string; shallows: string; sand: string; cloudTop: string; cloudShadow: string }
interface FrameState {
  w: number; h: number; dpr: number; scale: number; cloudOpacity: number;
  origin: L.Point; coast: Path2D; ocean: Path2D; island: Path2D; tiles: HTMLCanvasElement[];
}

const mod = (a: number, b: number): number => ((a % b) + b) % b;

function readPalette(el: Element): Palette {
  const cs = getComputedStyle(el);
  const v = (name: string, fallback: string): string => cs.getPropertyValue(name).trim() || fallback;
  return {
    sea: v("--sea", "#307c9e"), wave: v("--wave", "#276b8f"), crest: v("--crest", "#88d4d0"),
    coast: v("--coast", "#46a3b2"), shallows: v("--shallows", "#7bcec1"), sand: v("--sand", "#f5db8c"),
    cloudTop: v("--cloud-top", "#f4f4e3"), cloudShadow: v("--cloud-shadow", "#b8d5d9")
  };
}

/** Une image de vague (motif 72 × 52) pour la phase et l'échelle données, pré-rendue hors écran. */
function waveTile(palette: Palette, phase: number, scale: number, dpr: number): HTMLCanvasElement {
  const tw = Math.max(1, Math.round(WATER_W * scale * dpr)), th = Math.max(1, Math.round(WATER_H * scale * dpr));
  const c = document.createElement("canvas");
  c.width = tw; c.height = th;
  const g = c.getContext("2d");
  if (!g) return c;
  g.scale((WATER_W * scale * dpr) / WATER_W, (WATER_H * scale * dpr) / WATER_H); // unités du motif
  g.imageSmoothingEnabled = false;
  g.fillStyle = palette.sea;
  g.fillRect(0, 0, WATER_W, WATER_H);
  g.translate(WAVE_DX[phase], WAVE_DY[phase]);
  g.fillStyle = palette.wave; g.fill(new Path2D(WAVE_SHADOW));
  g.fillStyle = palette.crest; g.fill(new Path2D(WAVE_CREST));
  g.globalAlpha = 0.55; g.fill(new Path2D(WAVE_GLINTS));
  return c;
}

/**
 * Décor de la carte rétro (mer, vagues, côtes, nuages) : un canevas 2D au-dessus des tuiles, sous les arrêts et les
 * véhicules. Remplace l'ancien décor SVG dont l'animation à l'intérieur d'un motif forçait, à chaque pas, le
 * réenregistrement des motifs et la repeinte de toute la surface visible (très coûteux dézoomé, quand la mer couvre
 * tout l'écran). Ici la mer et les nuages sont de simples images répétées sur un canevas, redessinées seulement
 * quand la vague change de position (1,67 image/s), quand la carte bouge ou change d'échelle.
 */
export class RetroIsland extends L.Layer {
  private readonly canvas = document.createElement("canvas");
  private readonly curtain = document.createElement("div");
  private readonly cloudPath = new Path2D(cloud);
  private ctx: CanvasRenderingContext2D | null = null;
  private map: L.Map | null = null;
  private frame = 0;
  private anim = 0;
  private phase = -1;
  private state: FrameState | null = null;
  private palette: Palette | null = null;
  private paletteDirty = true;
  private tilesKey = "";
  private tiles: HTMLCanvasElement[] = [];
  private drawnOrigin?: L.Point;
  private travel?: AbortController;
  private observer: MutationObserver | null = null;
  private reduced: MediaQueryList | null = null;

  constructor(private readonly returnPoint: () => L.LatLngExpression) {
    super();
    this.canvas.className = "retro-island";
    this.canvas.setAttribute("aria-hidden", "true");
    this.curtain.className = "retro-curtain";
    this.curtain.hidden = true;
    this.curtain.setAttribute("aria-hidden", "true");
    this.curtain.innerHTML = `<span></span><i></i><i></i>`;
    L.DomEvent.disableClickPropagation(this.curtain);
    L.DomEvent.disableScrollPropagation(this.curtain);
  }

  override onAdd(map: L.Map): this {
    this.map = map;
    const pane = map.getPane("retro-island") ?? map.createPane("retro-island");
    pane.appendChild(this.canvas);
    map.getContainer().appendChild(this.curtain);
    this.ctx = this.canvas.getContext("2d");
    this.reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    map.on("move", this.schedule);
    map.on("zoom resize", this.update);
    // le thème jour/nuit et le mode rétro changent les couleurs (variables CSS) : on redessine aussitôt
    if (typeof MutationObserver !== "undefined") {
      this.observer = new MutationObserver(() => { this.paletteDirty = true; if (this.map) this.refresh(this.map); });
      this.observer.observe(map.getContainer(), { attributes: true, attributeFilter: ["class"] });
    }
    this.paletteDirty = true;
    this.draw(map);
    this.startAnimation();
    return this;
  }

  override onRemove(map: L.Map): this {
    map.off("move", this.schedule);
    map.off("zoom resize", this.update);
    this.travel?.abort();
    cancelAnimationFrame(this.frame);
    cancelAnimationFrame(this.anim);
    this.frame = 0; this.anim = 0; this.phase = -1;
    this.observer?.disconnect(); this.observer = null;
    this.drawnOrigin = undefined;
    this.state = null;
    this.map = null;
    this.canvas.remove();
    this.curtain.remove();
    return this;
  }

  private schedule = ({ target }: L.LeafletEvent): void => {
    const map = target as L.Map;
    const origin = map.getPixelOrigin().add(map.containerPointToLayerPoint([0, 0]));
    // Le décor déborde déjà de la fenêtre et se déplace avec le panneau Leaflet.
    if (!this.drawnOrigin || this.drawnOrigin.distanceTo(origin) >= 30) this.refresh(map);
  };
  private update = ({ target }: L.LeafletEvent): void => this.draw(target as L.Map);

  returnIfFar(map: L.Map): void {
    if (this.travel || !this.canvas.isConnected || returnBounds.contains(map.getCenter())) return;
    void this.cover(() => {
      map.setView(this.returnPoint(), Math.max(14, Math.min(16, map.getZoom())), { animate: false });
      this.draw(map);
    });
  }

  async cover(move: () => void): Promise<void> {
    this.travel?.abort();
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      move();
      return;
    }

    const travel = new AbortController();
    this.travel = travel;
    this.curtain.hidden = false;
    // Garder le rideau opaque de part et d'autre du changement de vue.
    const animation = this.curtain.animate([
      { "--cloud-slide": "110%", opacity: 0, easing: "ease-in-out" },
      { "--cloud-slide": "0%", opacity: 1, offset: 0.86 },
      { "--cloud-slide": "0%", opacity: 1 }
    ], { duration: 650, fill: "forwards" });
    travel.signal.addEventListener("abort", () => animation.cancel(), { once: true });
    try {
      await animation.finished;
      if (travel.signal.aborted) return;
      move();
      animation.reverse();
      await animation.finished;
    } catch (error) {
      if (!travel.signal.aborted) throw error;
    } finally {
      animation.cancel();
      if (this.travel === travel) {
        this.curtain.hidden = true;
        this.travel = undefined;
      }
    }
  }

  refresh(map: L.Map): void {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.draw(map);
    });
  }

  /** Boucle d'animation : ne redessine que lorsque la vague change de position (et jamais en arrière-plan). */
  private startAnimation(): void {
    cancelAnimationFrame(this.anim);
    const tick = (now: number): void => {
      this.anim = requestAnimationFrame(tick);
      if (document.hidden || !this.state || !this.ctx) return;
      const phase = this.reduced?.matches ? 0 : Math.floor(now / FRAME_MS) % WAVE_FRAMES;
      if (phase === this.phase) return;
      this.phase = phase;
      this.renderFrame();
    };
    this.anim = requestAnimationFrame(tick);
  }

  private draw(map: L.Map): void {
    const ctx = this.ctx;
    if (!ctx || !this.canvas.isConnected) return;
    const { x: width, y: height } = map.getSize();
    if (!width || !height) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const position = map.containerPointToLayerPoint([0, 0]);
    this.canvas.style.transform = `translate3d(${position.x}px,${position.y}px,0)`;
    const bw = Math.round(width * dpr), bh = Math.round(height * dpr);
    if (this.canvas.width !== bw || this.canvas.height !== bh) {
      this.canvas.width = bw; this.canvas.height = bh;
      this.canvas.style.width = width + "px";
      this.canvas.style.height = height + "px";
      this.tilesKey = "";
    }
    // la côte, arrondie au pixel près (comme avant) en coordonnées de la carte
    const coastD = rings.map(ring => ring.map((point, index) => {
      const { x, y } = map.latLngToContainerPoint(point);
      return (index ? "L" : "M") + (Math.round(x / 2) * 2) + " " + (Math.round(y / 2) * 2);
    }).join("") + "Z").join("");
    const margin = 64;
    // Les motifs suivent les coordonnées de la carte, et débordent légèrement pendant le glissement.
    const origin = this.drawnOrigin = map.getPixelOrigin().add(position);
    const zoom = map.getZoom();
    const scale = Math.max(0.7, Math.min(1.6, map.getZoomScale(zoom, 11)));
    const cloudOpacity = Math.max(0, Math.min(1, (17 - zoom) / 6));

    // Les couleurs (jour/nuit) ne sont relues que lorsque le thème a changé (observateur de classes)
    if (this.paletteDirty || !this.palette) { this.palette = readPalette(this.canvas); this.paletteDirty = false; }
    const palette = this.palette;
    const tilesKey = `${scale.toFixed(3)}|${dpr}|${Object.values(palette).join("|")}`;
    if (tilesKey !== this.tilesKey) {
      this.tilesKey = tilesKey;
      this.tiles = Array.from({ length: WAVE_FRAMES }, (_, phase) => waveTile(palette, phase, scale, dpr));
    }
    const ocean = new Path2D(`M-${margin} -${margin}H${width + margin}V${height + margin}H-${margin}Z${coastD}`);
    this.state = { w: width, h: height, dpr, scale, cloudOpacity, origin, coast: new Path2D(coastD), ocean, island: new Path2D(coastD), tiles: this.tiles };
    this.phase = this.reduced?.matches ? 0 : Math.floor(performance.now() / FRAME_MS) % WAVE_FRAMES;
    this.renderFrame();
  }

  /** Peint une image du décor : mer (motif de vagues répété, limité à la mer), côtes, puis nuages. */
  private renderFrame(): void {
    const ctx = this.ctx, st = this.state, palette = this.palette;
    if (!ctx || !st || !palette) return;
    const { w, h, dpr, scale, cloudOpacity, origin } = st;
    const margin = 64;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
    ctx.clearRect(0, 0, w, h);
    ctx.save();
    // Mer et côtes : seulement hors de l'île (même règle evenodd que l'ancien masque SVG)
    ctx.clip(st.ocean, "evenodd");
    ctx.imageSmoothingEnabled = false;
    const tile = st.tiles[this.phase] ?? st.tiles[0];
    const tw = WATER_W * scale, th = WATER_H * scale;
    const X = -mod(origin.x, tw), Y = -mod(origin.y, th);
    const startX = -margin - mod(-margin - X, tw), startY = -margin - mod(-margin - Y, th);
    for (let y = startY; y < h + margin; y += th) for (let x = startX; x < w + margin; x += tw) ctx.drawImage(tile, x, y, tw, th);
    ctx.imageSmoothingEnabled = true;
    ctx.lineJoin = "bevel";
    ctx.lineCap = "butt";
    for (const [color, width] of [[palette.coast, 30], [palette.shallows, 17], [palette.sand, 7]] as const) {
      ctx.strokeStyle = color; ctx.lineWidth = width;
      ctx.stroke(st.coast);
    }
    ctx.restore();
    // Nuages (aucun au-delà du zoom 17)
    if (cloudOpacity > 0.01) {
      const cw = CLOUD_W * scale, ch = CLOUD_H * scale;
      const CX = -mod(origin.x, cw), CY = -mod(origin.y, ch);
      const sx = -margin - mod(-margin - CX, cw), sy = -margin - mod(-margin - CY, ch);
      ctx.save();
      for (let y = sy; y < h + margin; y += ch) for (let x = sx; x < w + margin; x += cw) {
        ctx.save();
        ctx.translate(x, y);
        ctx.scale(scale, scale);
        const shape = (ox: number, oy: number, k: number, color: string, alpha: number): void => {
          ctx.save();
          ctx.translate(ox, oy); ctx.scale(k, k);
          ctx.globalAlpha = cloudOpacity * alpha;
          ctx.fillStyle = color;
          ctx.fill(this.cloudPath);
          ctx.restore();
        };
        shape(95, 49, 1.45, palette.cloudShadow, 0.9);
        shape(93, 43, 1.45, palette.cloudTop, 0.86);
        shape(398, 254, 1, palette.cloudShadow, 0.9);
        shape(397, 249, 1, palette.cloudTop, 0.86);
        ctx.restore();
      }
      ctx.restore();
    }
    ctx.globalAlpha = 1;
  }
}

// François SIROUX
