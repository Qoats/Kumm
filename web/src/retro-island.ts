import * as L from "leaflet";
import boundary from "../../data/eurometropole.json";

const rings = boundary.rings as L.LatLngTuple[][];
export const islandBounds = L.latLngBounds(rings.flat());
const returnBounds = islandBounds.pad(0.18);
const cloud = "M0 22h7V15h10V8h11V3h16v6h12v8h12v6h9v12H0z";

export function onIsland(lat: number, lon: number): boolean {
  if (!islandBounds.contains([lat, lon])) return false;
  let inside = false;
  for (const ring of rings) {
    for (let i = 1; i < ring.length; i++) {
      const [aLat, aLon] = ring[i - 1], [bLat, bLon] = ring[i];
      if ((aLat > lat) !== (bLat > lat) && lon < aLon + (bLon - aLon) * (lat - aLat) / (bLat - aLat)) inside = !inside;
    }
  }
  return inside;
}

/** Un décor SVG au-dessus des tuiles, sous les arrêts et les véhicules. */
export class RetroIsland extends L.Layer {
  private readonly svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  private readonly curtain = document.createElement("div");
  private origin?: L.LatLng;
  private frame = 0;
  private zoomTransition = false;
  private travel?: AbortController;

  constructor(private readonly returnPoint: () => L.LatLngExpression) {
    super();
    this.svg.classList.add("retro-island", "leaflet-zoom-animated");
    this.svg.setAttribute("aria-hidden", "true");
    this.svg.innerHTML = `
      <defs>
        <pattern id="retro-water" width="72" height="52" patternUnits="userSpaceOnUse">
          <rect class="retro-sea" width="72" height="52"/>
          <g class="retro-wave">
            <path class="retro-wave-shadow" d="M8 16h24v3H8zM13 13h11v3H13zM44 38h21v3H44zM49 35h9v3h-9zM-22 38h21v3h-21zM80 16h24v3H80z"/>
            <path class="retro-wave-crest" d="M12 12h14v2H12zM9 14h6v2H9zM48 34h12v2H48zM45 36h5v2h-5zM84 12h14v2H84zM81 14h6v2H81z"/>
            <path class="retro-wave-crest retro-glints" d="M50 9h6v2h-6zM17 37h7v2h-7zM33 25h5v2h-5zM66 20h4v2h-4z"/>
          </g>
        </pattern>
        <pattern id="retro-clouds" width="600" height="456" patternUnits="userSpaceOnUse">
          <path class="retro-cloud-shadow" d="${cloud}" transform="translate(95 49) scale(1.45)"/>
          <path class="retro-cloud-top" d="${cloud}" transform="translate(93 43) scale(1.45)"/>
          <path class="retro-cloud-shadow" d="${cloud}" transform="translate(398 254)"/>
          <path class="retro-cloud-top" d="${cloud}" transform="translate(397 249)"/>
        </pattern>
        <clipPath id="retro-ocean"><path data-ocean clip-rule="evenodd"/></clipPath>
      </defs>
      <path data-ocean fill="url(#retro-water)" fill-rule="evenodd"/>
      <g clip-path="url(#retro-ocean)" fill="none" stroke-linejoin="bevel">
        <path data-shore class="retro-shore-deep"/>
        <path data-shore class="retro-shore-shallow"/>
        <path data-shore class="retro-shore-sand"/>
      </g>
      <path data-ocean fill="url(#retro-clouds)" fill-rule="evenodd"/>`;
    this.curtain.className = "retro-curtain";
    this.curtain.hidden = true;
    this.curtain.setAttribute("aria-hidden", "true");
    this.curtain.innerHTML = `<span></span><i></i><i></i>`;
  }

  override onAdd(map: L.Map): this {
    const pane = map.getPane("retro-island") ?? map.createPane("retro-island");
    pane.appendChild(this.svg);
    map.getContainer().appendChild(this.curtain);
    map.on("move zoom resize", this.schedule);
    map.on("zoomanim", this.animateZoom);
    map.on("zoomend", this.finishZoom);
    this.draw(map);
    return this;
  }

  override onRemove(map: L.Map): this {
    map.off("move zoom resize", this.schedule);
    map.off("zoomanim", this.animateZoom);
    map.off("zoomend", this.finishZoom);
    this.travel?.abort();
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.zoomTransition = false;
    this.svg.remove();
    this.curtain.remove();
    return this;
  }

  private schedule = ({ target }: L.LeafletEvent): void => this.refresh(target as L.Map);
  private finishZoom = ({ target }: L.LeafletEvent): void => {
    this.zoomTransition = false;
    this.draw(target as L.Map);
  };

  private animateZoom = ({ target, center, zoom }: L.ZoomAnimEvent): void => {
    const map = target as L.Map;
    if (!this.origin) return;
    this.zoomTransition = true;
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    const topLeft = map.project(center, zoom).subtract(map.getSize().divideBy(2)).round();
    const position = map.project(this.origin, zoom).subtract(topLeft).add(map.containerPointToLayerPoint([0, 0]));
    this.svg.style.transform = `translate3d(${position.x}px,${position.y}px,0) scale(${map.getZoomScale(zoom)})`;
  };

  async returnIfFar(map: L.Map): Promise<void> {
    if (this.travel || !this.svg.isConnected || returnBounds.contains(map.getCenter())) return;
    const recenter = () => {
      map.setView(this.returnPoint(), Math.max(14, Math.min(16, map.getZoom())), { animate: false });
      this.draw(map);
    };
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      recenter();
      return;
    }

    const travel = new AbortController();
    this.travel = travel;
    this.curtain.hidden = false;
    const animation = this.curtain.animate([
      { "--cloud-slide": "110%", opacity: 0 },
      { "--cloud-slide": "0%", opacity: 1 }
    ], { duration: 300, easing: "ease-in-out", fill: "forwards" });
    travel.signal.addEventListener("abort", () => animation.cancel(), { once: true });
    try {
      await animation.finished;
      if (travel.signal.aborted) return;
      recenter();
      animation.reverse();
      await animation.finished;
    } catch (error) {
      if (!travel.signal.aborted) throw error;
    } finally {
      animation.cancel();
      this.curtain.hidden = true;
      this.travel = undefined;
    }
  }

  refresh(map: L.Map): void {
    if (this.frame || this.zoomTransition) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.draw(map);
    });
  }

  private draw(map: L.Map): void {
    if (!this.svg.isConnected) return;
    const { x: width, y: height } = map.getSize();
    if (!width || !height) return;
    this.origin = map.containerPointToLatLng([0, 0]);
    const position = map.containerPointToLayerPoint([0, 0]);
    this.svg.style.transform = `translate3d(${position.x}px,${position.y}px,0)`;
    this.svg.setAttribute("width", String(width));
    this.svg.setAttribute("height", String(height));
    const coast = rings.map(ring => ring.map((point, index) => {
      const { x, y } = map.latLngToContainerPoint(point);
      return (index ? "L" : "M") + (Math.round(x / 2) * 2) + " " + (Math.round(y / 2) * 2);
    }).join("") + "Z").join("");
    // Le motif est ancré dans la carte et déborde de la fenêtre pendant le zoom animé.
    const origin = map.project(this.origin);
    const scale = Math.max(0.7, Math.min(1.6, map.getZoomScale(map.getZoom(), 11)));
    for (const [id, w, h] of [["retro-water", 72, 52], ["retro-clouds", 600, 456]] as const) {
      const x = -origin.x % (w * scale), y = -origin.y % (h * scale);
      this.svg.querySelector(`#${id}`)?.setAttribute("patternTransform", `translate(${x} ${y}) scale(${scale})`);
    }
    const margin = 5 * Math.max(width, height);
    const ocean = `M-${margin} -${margin}H${width + margin}V${height + margin}H-${margin}Z${coast}`;
    this.svg.querySelectorAll("[data-ocean]").forEach(path => path.setAttribute("d", ocean));
    this.svg.querySelectorAll("[data-shore]").forEach(path => path.setAttribute("d", coast));
  }
}

// François SIROUX
