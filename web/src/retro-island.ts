import * as L from "leaflet";
import boundary from "../../data/eurometropole.json";

const rings = boundary.rings as L.LatLngTuple[][];
export const islandBounds = L.latLngBounds(rings.flat());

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
  private frame = 0;

  constructor() {
    super();
    this.svg.classList.add("retro-island", "leaflet-zoom-hide");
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
        <clipPath id="retro-ocean"><path data-ocean clip-rule="evenodd"/></clipPath>
      </defs>
      <path data-ocean fill="url(#retro-water)" fill-rule="evenodd"/>
      <g clip-path="url(#retro-ocean)" fill="none" stroke-linejoin="bevel">
        <path data-shore class="retro-shore-deep"/>
        <path data-shore class="retro-shore-shallow"/>
        <path data-shore class="retro-shore-sand"/>
      </g>`;
  }

  override onAdd(map: L.Map): this {
    const pane = map.getPane("retro-island") ?? map.createPane("retro-island");
    pane.appendChild(this.svg);
    map.on("move zoom resize", this.schedule);
    this.refresh(map);
    return this;
  }

  override onRemove(map: L.Map): this {
    map.off("move zoom resize", this.schedule);
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.svg.remove();
    return this;
  }

  private schedule = ({ target }: L.LeafletEvent): void => this.refresh(target as L.Map);

  refresh(map: L.Map): void {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.draw(map);
    });
  }

  private draw(map: L.Map): void {
    if (!this.svg.isConnected) return;
    const { x: width, y: height } = map.getSize();
    if (!width || !height) return;
    const origin = map.containerPointToLayerPoint([0, 0]);
    this.svg.style.transform = `translate(${origin.x}px,${origin.y}px)`;
    this.svg.setAttribute("width", String(width));
    this.svg.setAttribute("height", String(height));
    const bounds = map.getBounds();
    const coast = islandBounds.intersects(bounds) ? rings.map(ring => ring.map((point, index) => {
      const { x, y } = map.latLngToContainerPoint(point);
      return (index ? "L" : "M") + (Math.round(x / 2) * 2) + " " + (Math.round(y / 2) * 2);
    }).join("") + "Z").join("") : "";
    const ocean = `M0 0H${width}V${height}H0Z${coast}`;
    this.svg.querySelectorAll("[data-ocean]").forEach(path => path.setAttribute("d", ocean));
    this.svg.querySelectorAll("[data-shore]").forEach(path => path.setAttribute("d", coast));
  }
}

// François SIROUX
