import { useEffect, useMemo, useRef, useState } from "react";
import DeckGL, { type DeckGLRef } from "@deck.gl/react";
import {
  COORDINATE_SYSTEM,
  LinearInterpolator,
  MapView as DeckMapView,
  OrthographicView,
  WebMercatorViewport,
} from "@deck.gl/core";
import type { PickingInfo } from "@deck.gl/core";
import {
  GeoJsonLayer,
  IconLayer,
  PathLayer,
  PolygonLayer,
  ScatterplotLayer,
  TextLayer,
} from "@deck.gl/layers";
import { TripsLayer } from "@deck.gl/geo-layers";
import { Map as BaseMap } from "react-map-gl/maplibre";
import "maplibre-gl/dist/maplibre-gl.css";
// maplibre looks for its worker next to its own module, which after bundling is
// a file Vite never emits (/assets/maplibre-gl-worker.mjs, a 404). `?worker&url`
// has Vite build the worker -- with the shared chunk it imports -- and hand over
// where it put it. Only a URL, so maplibre itself still loads lazily.
import maplibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import type { LabelSeries, LabelUnit, MovingRegion, Trip } from "../api/client";
import type { Layer, RGB, Selection } from "../layers/useLayers";
import { isSelectedFeature } from "../layers/rows";
import type { Theme } from "../theme";
import { iconAtlas, iconInkBelow } from "../layers/icons";
import {
  LabelPlacer,
  LABEL_FONT_FAMILY,
  LABEL_FONT_SIZE_PX,
  LABEL_FONT_WEIGHT,
  LABEL_LINE_HEIGHT,
  LABEL_LINE_PX,
} from "./declutter";
import {
  projectBBox,
  projectGeoJSON,
  projectRegions,
  projectTrips,
  PROJECTION_LABEL,
  unprojectPoint,
  type Projection,
} from "./projection";
import { useDraw } from "./draw/useDraw";
import { useBoxZoom, type PixelBox } from "./useBoxZoom";
import type { Shape, ShapeType } from "./draw/secondoValue";
import { BASEMAPS, loadBasemap, saveBasemap, type BasemapId } from "./basemaps";

type BBox = [number, number, number, number];

const orthoView = new OrthographicView({ id: "ortho", flipY: false });
const geoView = new DeckMapView({ id: "geo", repeat: true });

// A bbox is geographic when it fits within valid lon/lat ranges. SECONDO's own
// coordinate systems (e.g. berlintest ~10000) fall outside and stay Cartesian.
function isGeographic(bbox: BBox | undefined): boolean {
  if (!bbox) return false;
  const [minx, miny, maxx, maxy] = bbox;
  return (
    minx >= -180 && maxx <= 180 && miny >= -90 && maxy <= 90 &&
    // reject a degenerate 0-area bbox around (0,0)
    !(minx === 0 && miny === 0 && maxx === 0 && maxy === 0)
  );
}

// Interpolate a moving object's position along its (normalized) path at time
// `t`, or null when it is not defined at t. Same piecewise-linear model the
// HoeseViewer uses; here it drives the exact-position dots.
/**
 * The text of a symbolic trajectory at time `t`, or null when it has none
 * then. The constant-valued counterpart of `positionAt`: a label holds for its
 * whole interval, and the gaps between intervals are real -- a matched track
 * leaves the network the labels describe, and nothing should be written over
 * the stretch where it did.
 */
function labelAt(series: LabelSeries, t: number): string | null {
  const units = series.units;
  if (units.length === 0) return null;
  if (t < units[0][0] || t > units[units.length - 1][1]) return null;
  for (const [t0, t1, text] of units) {
    if (t < t0) return null; // inside a gap between two units
    if (t <= t1) return text;
  }
  return null;
}

function positionAt(trip: Trip, t: number): [number, number] | null {
  const ts = trip.timestamps;
  const path = trip.path;
  if (ts.length < 2 || t < ts[0] || t > ts[ts.length - 1]) return null;
  for (let i = 0; i < ts.length - 1; i++) {
    if (t >= ts[i] && t <= ts[i + 1]) {
      const span = ts[i + 1] - ts[i] || 1;
      const f = (t - ts[i]) / span;
      const [x0, y0] = path[i];
      const [x1, y1] = path[i + 1];
      return [x0 + f * (x1 - x0), y0 + f * (y1 - y0)];
    }
  }
  return null;
}

// The polygon rings of a moving region at time `t`, or null when it is not
// defined then. Each vertex interpolates linearly across its unit -- the same
// model as moving points, and what the HoeseViewer's Dsplmovingregion does.
function facesAt(region: MovingRegion, t: number): [number, number][][][] | null {
  for (const unit of region.units) {
    const [t0, t1] = unit.interval;
    if (t >= t0 && t <= t1) {
      const f = t1 > t0 ? (t - t0) / (t1 - t0) : 0;
      return unit.faces.map((face) =>
        face.map((cycle) =>
          cycle.map(
            ([x0, y0, x1, y1]) =>
              [x0 + f * (x1 - x0), y0 + f * (y1 - y0)] as [number, number]
          )
        )
      );
    }
  }
  return null;
}

// Where a feature's label goes: the point itself, or the mean of a line's or
// region's vertices -- the same "middle of the thing" the HoeseViewer writes a
// region's label at. Good enough for a label; not a true area centroid.
function labelAnchor(geometry: {
  coordinates?: unknown;
}): [number, number] | null {
  let sx = 0;
  let sy = 0;
  let n = 0;
  const walk = (c: unknown) => {
    if (
      Array.isArray(c) &&
      c.length >= 2 &&
      typeof c[0] === "number" &&
      typeof c[1] === "number"
    ) {
      sx += c[0];
      sy += c[1];
      n++;
    } else if (Array.isArray(c)) {
      for (const x of c) walk(x);
    }
  };
  walk(geometry?.coordinates);
  return n > 0 ? [sx / n, sy / n] : null;
}

// Whether the canvas under the labels is light. In geographic mode the basemap
// paints it, so the chosen basemap decides and the app theme does not come into
// it -- OSM raster is light, imagery and dark-matter are not. The Cartesian
// canvas, and the geographic one with no basemap, is `--bg-deep`, which does
// follow the theme.
function onLightCanvas(
  geographic: boolean,
  theme: Theme,
  basemap: BasemapId
): boolean {
  const light = geographic ? BASEMAPS[basemap].light : null;
  return light ?? theme === "light";
}

// Ink and halo for a layer's labels.
//
// A saturated layer colour is unreadable as 12px text on either canvas, so the
// hue is pushed most of the way to whichever end contrasts with the background:
// near-black over the light basemap, near-white over the dark one. What is left
// of the hue is still enough to tell two layers' labels apart.
function labelInk([r, g, b]: RGB, onLight: boolean): [number, number, number] {
  const mix = (v: number, target: number) => Math.round(v + (target - v) * 0.78);
  return onLight
    ? [mix(r, 16), mix(g, 18), mix(b, 22)]
    : [mix(r, 255), mix(g, 255), mix(b, 255)];
}

function labelHalo(onLight: boolean): [number, number, number, number] {
  return onLight ? [255, 255, 255, 235] : [8, 10, 14, 225];
}

// Shared by the static and the moving-object labels, which otherwise drift
// apart.
//
// The contrast comes from a halo the shape of the letters, the way a printed
// map does it -- not from the plate this used to draw. A plate reads as a
// sticker laid on top of the map; a halo reads as a label the map has made
// room for.
const LABEL_TEXT = {
  getSize: LABEL_FONT_SIZE_PX,
  sizeUnits: "pixels" as const,
  getTextAnchor: "middle" as const,
  getAlignmentBaseline: "center" as const,
  // deck's default font is Monaco; nothing on a map is set in monospace. Shared
  // with the decluttering, which has to reserve the box deck then draws into.
  fontFamily: LABEL_FONT_FAMILY,
  fontWeight: LABEL_FONT_WEIGHT,
  // Multi-line labels exist (a moving point carries one line per symbolic
  // trajectory), and deck's default of 1.0 sets them solid. Shared with the
  // decluttering for the same reason the font is.
  lineHeight: LABEL_LINE_HEIGHT,
  // SECONDO data is Latin-1: without an automatic character set the umlauts in
  // street and restaurant names come out as placeholders.
  characterSet: "auto" as const,
};

// The halo is eight copies of the text, nudged outwards and drawn underneath
// the text itself.
//
// deck draws a proper halo for SDF glyphs via `outlineWidth`, and this did use
// that. But deck's font atlas sizes a glyph's cell from
// `actualBoundingBoxRight - actualBoundingBoxLeft`, which *subtracts* the ink
// sitting left of the origin instead of adding it. Glyphs with a left overhang
// therefore get a cell too narrow and are sampled down to a sliver -- in a
// sans-serif that is exactly "J" and "j", and German data is full of them
// ("Johann", "Jena", "Jungfernheide"). It reproduces at deck's stock SDF
// settings as well as at any tuning of buffer/radius/fontSize, so it is their
// atlas rather than our parameters, and there is no fixing it from out here.
// Plain bitmap glyphs have no such problem and are exact at this size, so the
// halo is drawn by hand instead.
//
// Eight directions rather than four: with four, the diagonal of a stroke shows
// through the gap between them. The cost is eight times the glyph geometry but
// still only one extra layer, and decluttering has already cut the labels down
// to what fits on screen.
const HALO_RADIUS_PX = 1.4;
const HALO_RING: [number, number][] = [
  [0, -1],
  [0.7, -0.7],
  [1, 0],
  [0.7, 0.7],
  [0, 1],
  [-0.7, 0.7],
  [-1, 0],
  [-0.7, -0.7],
].map(([x, y]) => [x * HALO_RADIUS_PX, y * HALO_RADIUS_PX]);

interface HaloDatum {
  position: [number, number];
  text: string;
  offset: [number, number];
}

/** Each label once per halo direction, so one layer draws the whole ring. */
function haloCopies(labels: LabelDatum[], dropPx: number): HaloDatum[] {
  const out: HaloDatum[] = [];
  for (const [ox, oy] of HALO_RING) {
    for (const d of labels) {
      out.push({ ...d, offset: [ox, (d.drop ?? dropPx) + oy] });
    }
  }
  return out;
}

// Where an anchor lands in screen pixels, for deciding which labels overlap.
// Only differences between two anchors matter -- a rectangle overlaps another
// wherever the origin happens to be -- so this leaves the pan out and needs
// nothing from the canvas.
function toScreenPx(
  [x, y]: [number, number],
  geographic: boolean,
  zoom: number
): [number, number] {
  const scale = 2 ** zoom;
  // OrthographicView with flipY false: y points up, one world unit per pixel at
  // zoom 0. Screen y grows downwards, hence the negation.
  if (!geographic) return [x * scale, -y * scale];
  // Web Mercator: 360 degrees of longitude span 512 * 2^zoom pixels, and
  // latitude goes through the Mercator projection rather than a cos(lat)
  // approximation -- it costs one log and is simply correct.
  const world = 512 * scale;
  return [
    (world / 360) * x,
    (world / (2 * Math.PI)) *
      -Math.log(Math.tan(Math.PI / 4 + (y * Math.PI) / 360)),
  ];
}

interface LabelDatum {
  position: [number, number];
  /** May hold newlines; the lines are drawn as a block below the anchor. */
  text: string;
  /**
   * How far below the anchor the middle of this label sits, overriding the
   * caller's default. Per datum rather than per layer because a stack's height
   * depends on how many of its lines are defined at this instant -- one dot can
   * be showing two and its neighbour one. Setting it keeps the *top* line where
   * a single-line label would be, so a stack that loses a line does not jump.
   */
  drop?: number;
}

// A moving object's exact position at the current instant, plus the tuple it
// came from so picking and labelling still have the attributes.
interface PositionDatum {
  position: [number, number];
  properties: unknown;
}

function unionBBox(layers: Layer[]): BBox | undefined {
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
  for (const l of layers) {
    for (const b of [l.geojson?.bbox, l.temporal?.bbox]) {
      if (b) {
        minx = Math.min(minx, b[0]);
        miny = Math.min(miny, b[1]);
        maxx = Math.max(maxx, b[2]);
        maxy = Math.max(maxy, b[3]);
      }
    }
  }
  return minx === Infinity ? undefined : [minx, miny, maxx, maxy];
}

/** The extent of a set of GeoJSON geometries, whatever their nesting depth.
 *  Used only to frame one selected tuple, so walking the coordinates is fine --
 *  the layer bboxes come from the backend, which builds them as it goes. */
function geomsBBox(geoms: { coordinates: unknown }[]): BBox | undefined {
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
  const walk = (c: unknown) => {
    if (!Array.isArray(c)) return;
    if (typeof c[0] === "number" && typeof c[1] === "number") {
      const [x, y] = c as [number, number];
      if (x < minx) minx = x;
      if (x > maxx) maxx = x;
      if (y < miny) miny = y;
      if (y > maxy) maxy = y;
      return;
    }
    for (const part of c) walk(part);
  };
  for (const g of geoms) walk(g.coordinates);
  return minx === Infinity ? undefined : [minx, miny, maxx, maxy];
}

/** Give a selected object room around it, and give a *point* -- which has no
 *  extent at all -- some to begin with, or fitting it lands the view at a zoom
 *  derived from floating-point epsilon. `all` is the whole data's extent, so a
 *  lone point is framed at a scale that relates to the dataset. */
function padded(b: BBox, all: BBox | undefined): BBox {
  const ref = all ? Math.max(all[2] - all[0], all[3] - all[1]) : 1;
  const pad = Math.max(b[2] - b[0], b[3] - b[1], ref * 0.02) * 0.5;
  return [b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad];
}

function fitCartesian(bbox: BBox | undefined) {
  if (!bbox) return { target: [0, 0, 0] as [number, number, number], zoom: 0 };
  const [minx, miny, maxx, maxy] = bbox;
  const spanX = Math.max(maxx - minx, 1e-6);
  const spanY = Math.max(maxy - miny, 1e-6);
  return {
    target: [(minx + maxx) / 2, (miny + maxy) / 2, 0] as [number, number, number],
    zoom: Math.log2(Math.min((900 * 0.9) / spanX, (700 * 0.9) / spanY)),
  };
}

function fitGeographic(bbox: BBox | undefined) {
  // No layers (e.g. the last one was just removed): show a neutral world view.
  if (!bbox) return { longitude: 0, latitude: 0, zoom: 1 };
  // Defensive clamp: Web Mercator blows up outside these ranges, which would
  // silently degrade into a whole-world view.
  const clampLon = (v: number) => Math.min(180, Math.max(-180, v));
  const clampLat = (v: number) => Math.min(85, Math.max(-85, v));
  const [minx, miny, maxx, maxy] = [
    clampLon(bbox[0]),
    clampLat(bbox[1]),
    clampLon(bbox[2]),
    clampLat(bbox[3]),
  ];
  if (maxx - minx < 1e-9 || maxy - miny < 1e-9) {
    return { longitude: (minx + maxx) / 2, latitude: (miny + maxy) / 2, zoom: 14 };
  }
  const vp = new WebMercatorViewport({ width: 720, height: 800 });
  const { longitude, latitude, zoom } = vp.fitBounds(
    [
      [minx, miny],
      [maxx, maxy],
    ],
    { padding: 40 }
  );
  return { longitude, latitude, zoom: Math.min(zoom, 18) };
}

interface Props {
  layers: Layer[];
  globalT0: number;
  currentTime: number;
  projection: Projection;
  onProjectionChange: (p: Projection) => void;
  // Only the labels care: their ink and halo swap over on a light canvas.
  theme: Theme;
  onSelect: (layerId: string | null, object: unknown) => void;
  /** The selected tuple, drawn on top of everything else. */
  selection: Selection | null;
  /** A request to fit the view to one tuple's geometry. Only ever set by the
   *  grid's ◎: a selection made *on the map* must leave the view alone, which
   *  is the `isMouseSelected` guard around HoeseViewer.makeSelectionVisible.
   *  The nonce makes asking twice for the same row act twice. */
  focus: { layerId: string; row: number | null; attr: string | null; nonce: number } | null;
  /** A shape the user finished drawing, in the data's own coordinates. The
   *  drawing tools are hidden when this is not given (no database open). */
  onDrawn?: (shape: Shape) => void;
}

const DRAW_TOOLS: { type: ShapeType; glyph: string; title: string }[] = [
  { type: "rect", glyph: "▭", title: "Draw a rectangle (rect)" },
  { type: "region", glyph: "⬠", title: "Draw a region" },
  { type: "line", glyph: "╱", title: "Draw a line" },
  { type: "point", glyph: "•", title: "Draw a point" },
];

export function MapView({
  layers,
  globalT0,
  currentTime,
  projection,
  onProjectionChange,
  theme,
  onSelect,
  selection,
  focus,
  onDrawn,
}: Props) {
  // Clicks are in render coordinates; under a projection they go back to the
  // data's own before anything is stored, so a region drawn over OSM is saved
  // in the same BBBike units as the data it is meant to query.
  const deckRef = useRef<DeckGLRef>(null);
  // The map is deck's canvas and, in geographic mode, the basemap under it --
  // both inside the canvas's parent. The controls are siblings.
  const isMapTarget = (target: Element) =>
    !!deckRef.current?.deck?.getCanvas()?.parentElement?.contains(target);
  const wrapRef = useRef<HTMLDivElement>(null);
  // The draw tools stay folded behind one button until asked for, and fold
  // away again once a shape is finished -- they are occasional, the map is not.
  const [drawOpen, setDrawOpen] = useState(false);
  const draw = useDraw(
    (type, coords) => {
      setDrawOpen(false);
      onDrawn?.({ type, coords: coords.map((c) => unprojectPoint(c, projection)) });
    },
    (clientX, clientY, target) => {
      const deck = deckRef.current?.deck;
      const canvas = deck?.getCanvas();
      if (!deck || !canvas || !isMapTarget(target)) return null;
      const r = canvas.getBoundingClientRect();
      const c = deck.getViewports()[0]?.unproject([clientX - r.left, clientY - r.top]);
      return c && Number.isFinite(c[0]) ? [c[0], c[1]] : null;
    }
  );
  // Apply the chosen projection to each layer's coordinates once (not per
  // frame). With "berlinmod" the local BBBike coordinates become WGS84 lon/lat.
  const layersToRender = useMemo(() => {
    if (projection === "none") return layers;
    return layers.map((l) => ({
      ...l,
      geojson: l.geojson ? projectGeoJSON(l.geojson, projection) : null,
      temporal: l.temporal
        ? {
            ...l.temporal,
            trips: projectTrips(l.temporal.trips, projection),
            regions: projectRegions(l.temporal.regions ?? [], projection),
            // Plots and symbolic labels ride through on the spread: neither
            // holds coordinates, so there is nothing in them to project.
            //
            // The bbox must be projected too, or the view fit would treat raw
            // world coordinates as lon/lat (moving objects showed the globe).
            // Plot-only objects (mreal/mint) have no geometry, hence no bbox.
            bbox: l.temporal.bbox
              ? projectBBox(l.temporal.bbox, projection)
              : null,
          }
        : null,
    }));
  }, [layers, projection]);

  const bbox = useMemo(() => unionBBox(layersToRender), [layersToRender]);
  const geographic = useMemo(
    () => projection !== "none" || isGeographic(bbox),
    [bbox, projection]
  );
  // The view that fits the current data in the current projection. deck.gl's
  // OrthographicViewState / MapViewState union is awkward to thread through
  // controlled state, so this view state is intentionally loosely typed.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type VState = any;
  const fit = useMemo<VState>(
    () => (geographic ? fitGeographic(bbox) : fitCartesian(bbox)),
    [bbox, geographic]
  );

  // Controlled view state: user pan/zoom updates it. We deliberately re-fit
  // ONLY when a layer the map has never shown appears, or the data moves to a
  // whole new coordinate space -- the projection changed, or the union bbox
  // crossed the geographic/Cartesian line. Editing a layer's style, toggling
  // visibility or removing a layer must leave the view exactly where the user
  // put it. The "adjust state during render" pattern keeps `views` and
  // `viewState` in sync in the same render.
  //
  // The geographic flag has to be watched, not just the projection: removing a
  // layer can flip it. Querying strassen (berlintest Cartesian) and then
  // wanderung (GPS lon/lat) gives a union bbox outside lon/lat range, so the
  // map is Cartesian; dropping strassen leaves wanderung's geographic bbox
  // alone. Without a re-fit the MapView controller would then be handed an
  // orthographic {target, zoom} with no longitude/latitude and assert.
  const [viewState, setViewState] = useState<VState>(fit);
  // Which basemap paints the geographic canvas. Nothing outside the map cares,
  // so it is not lifted to App -- and the picker has to hide itself in
  // Cartesian mode, which only this component knows about.
  const [basemap, setBasemap] = useState<BasemapId>(loadBasemap);
  const [fitState, setFitState] = useState<{
    seen: string[];
    projection: Projection;
    geographic: boolean;
  }>({ seen: [], projection, geographic });
  const unseen = layersToRender.filter((l) => !fitState.seen.includes(l.id));
  const spaceChanged =
    fitState.projection !== projection || fitState.geographic !== geographic;
  if (unseen.length > 0 || spaceChanged) {
    setFitState({
      seen: [...fitState.seen, ...unseen.map((l) => l.id)],
      projection,
      geographic,
    });
    setViewState(fit);
  }

  // The extent of whatever is currently highlighted, cached from the render
  // that built it so the effect below does not have to resolve the geometry a
  // second time. Deterministic from props, so a discarded render writes the
  // same value.
  const selExtent = useRef<BBox | undefined>(undefined);

  // Fit the view to the tuple the grid asked for -- and only then. A selection
  // made on the map deliberately leaves the view where the user put it, which
  // is HoeseViewer's `isMouseSelected` guard: without it, clicking a feature
  // recentres the map out from under the click.
  useEffect(() => {
    if (!focus) return;
    const b = selExtent.current;
    if (!b) return;
    const box = padded(b, bbox);
    setViewState(geographic ? fitGeographic(box) : fitCartesian(box));
    // The nonce alone: asking twice for the same row has to act twice, and
    // re-running because the data changed would fight the user's own panning.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.nonce]);

  // Once deck has handed a Cartesian view state back -- after any pan or
  // wheel -- it carries a zoom per axis, `zoomX`/`zoomY`, and deck's
  // orthographic controller then ignores `zoom` altogether. Setting a zoom
  // therefore has to drop them, or the buttons below change nothing on screen.
  const withZoom = (vs: VState, zoom: number): VState => {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { zoomX, zoomY, ...rest } = vs;
    return { ...rest, zoom };
  };
  const zoomBy = (delta: number) =>
    setViewState((vs: VState) => withZoom(vs, (vs.zoom ?? 0) + delta));
  const recenter = () => setViewState(fit);

  // Zoom so the dragged box fills the map. The box is in screen pixels, so this
  // is the same for both views: its middle becomes the centre, and the zoom
  // grows by however many times the box fits into the canvas along its tighter
  // axis -- 2^zoom is the scale in OrthographicView and Web Mercator alike, and
  // the middle of a box on screen is the middle of it in Mercator space too.
  const zoomToBox = (b: PixelBox) => {
    const deck = deckRef.current?.deck;
    const canvas = deck?.getCanvas();
    const vp = deck?.getViewports()[0];
    if (!canvas || !vp) return;
    const r = canvas.getBoundingClientRect();
    const c = vp.unproject([(b.x0 + b.x1) / 2 - r.left, (b.y0 + b.y1) / 2 - r.top]);
    if (!c || !Number.isFinite(c[0]) || !Number.isFinite(c[1])) return;
    const scale = Math.min(
      r.width / Math.abs(b.x1 - b.x0),
      r.height / Math.abs(b.y1 - b.y0)
    );
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    setViewState((vs: VState) => {
      const zoom = (vs.zoom ?? 0) + Math.log2(scale);
      return geographic
        ? {
            ...vs,
            longitude: c[0],
            latitude: c[1],
            // Where fitting stops too; the basemaps have nothing finer.
            zoom: Math.min(zoom, 18),
            transitionDuration: reduced ? 0 : 300,
            transitionInterpolator: new LinearInterpolator(["longitude", "latitude", "zoom"]),
          }
        : {
            ...withZoom(vs, zoom),
            target: [c[0], c[1], 0],
            transitionDuration: reduced ? 0 : 300,
            transitionInterpolator: new LinearInterpolator(["target", "zoom"]),
          };
    });
  };
  const box = useBoxZoom(zoomToBox, isMapTarget, !draw.mode);
  const coordinateSystem = geographic
    ? COORDINATE_SYSTEM.LNGLAT
    : COORDINATE_SYSTEM.CARTESIAN;
  const onLight = onLightCanvas(geographic, theme, basemap);
  const haloColor = labelHalo(onLight);
  // Deciding which labels overlap means putting their anchors in screen pixels,
  // which takes the current scale (see toScreenPx).
  const zoomLevel: number = viewState?.zoom ?? 0;

  const tripsById = useMemo(() => {
    const m = new Map<string, Trip[]>();
    for (const l of layersToRender) {
      if (l.temporal) {
        m.set(
          l.id,
          l.temporal.trips.map((tr) => ({
            ...tr,
            timestamps: tr.timestamps.map((t) => t - globalT0),
          }))
        );
      }
    }
    return m;
  }, [layersToRender, globalT0]);

  // Same normalisation for moving regions: unit intervals are absolute POSIX
  // seconds, while `currentTime` runs from the shared t0.
  const regionsById = useMemo(() => {
    const m = new Map<string, MovingRegion[]>();
    for (const l of layersToRender) {
      const regions = l.temporal?.regions;
      if (regions && regions.length > 0) {
        m.set(
          l.id,
          regions.map((r) => ({
            ...r,
            units: r.units.map((u) => ({
              ...u,
              interval: [u.interval[0] - globalT0, u.interval[1] - globalT0] as [
                number,
                number,
              ],
            })),
          }))
        );
      }
    }
    return m;
  }, [layersToRender, globalT0]);

  // And for the symbolic trajectories, grouped by the tuple row they came from
  // so a moving point can find its own. A row keeps its series in schema order,
  // which is the order their lines are stacked in.
  const labelSeriesById = useMemo(() => {
    const m = new Map<string, Map<number, LabelSeries[]>>();
    for (const l of layersToRender) {
      const series = l.temporal?.labels;
      if (!series || series.length === 0) continue;
      const byRow = new Map<number, LabelSeries[]>();
      for (const s of series) {
        const shifted: LabelSeries = {
          ...s,
          units: s.units.map(
            ([t0, t1, text]): LabelUnit => [t0 - globalT0, t1 - globalT0, text]
          ),
        };
        const bucket = byRow.get(s.row);
        if (bucket) bucket.push(shifted);
        else byRow.set(s.row, [shifted]);
      }
      m.set(l.id, byRow);
    }
    return m;
  }, [layersToRender, globalT0]);

  // Label text and anchors per layer, computed once rather than per frame: the
  // map re-renders on every animation tick, and walking each feature's
  // coordinates there would be wasted work. Anchors come from the *projected*
  // geometry, so labels follow the data into geographic mode.
  const labelsById = useMemo(() => {
    const m = new Map<string, LabelDatum[]>();
    for (const l of layersToRender) {
      // An attribute if one was chosen, otherwise the caption typed for a layer
      // that has no attributes to offer (an individual object).
      const attr = l.style.label;
      const fixed = l.style.labelText;
      if ((!attr && !fixed) || !l.geojson) continue;
      const data: LabelDatum[] = [];
      for (const f of l.geojson.features as {
        properties?: Record<string, unknown>;
        geometry?: { coordinates?: unknown };
      }[]) {
        const value = attr ? f.properties?.[attr] : fixed;
        if (value === undefined || value === null || value === "") continue;
        const at = f.geometry ? labelAnchor(f.geometry) : null;
        if (at) data.push({ position: at, text: String(value) });
      }
      if (data.length > 0) m.set(l.id, data);
    }
    return m;
  }, [layersToRender]);

  const combinedDuration = useMemo(() => {
    let span = 0;
    for (const l of layersToRender)
      if (l.temporal)
        span = Math.max(span, l.temporal.timeDomain[1] - l.temporal.timeDomain[0]);
    return span;
  }, [layersToRender]);
  const trailLength = Math.max(combinedDuration * 0.08, 60);

  // One placer for the whole frame, so labels of different layers give way to
  // each other and not only to their own.
  const placer = new LabelPlacer();

  // Keep the labels that still find room, testing the box each one will occupy
  // once it has been dropped below its anchor.
  const placeLabels = (data: LabelDatum[], dropPx: number): LabelDatum[] =>
    data.filter((d) => {
      const [x, y] = toScreenPx(d.position, geographic, zoomLevel);
      return placer.place(d.text, x, y + (d.drop ?? dropPx));
    });

  const deckLayers = [];
  // What the symbolic trajectories say this frame, for the e2e check to read
  // off the DOM: the feature is "the text changes as the dot moves", and a
  // pixel count cannot tell you that. Symbolic lines only -- a relation of a
  // thousand named features would otherwise rewrite an attribute every frame.
  const symbolicTexts: string[] = [];

  // Static features, moving regions and moving points are all labelled the same
  // way, so they all come through here: declutter, then draw the halo ring
  // under the text.
  const pushLabels = (
    id: string,
    candidates: LabelDatum[],
    dropPx: number,
    color: RGB
  ) => {
    const data = placeLabels(candidates, dropPx);
    if (data.length === 0) return;
    deckLayers.push(
      new TextLayer<HaloDatum>({
        id: `${id}-halo`,
        data: haloCopies(data, dropPx),
        coordinateSystem,
        ...LABEL_TEXT,
        getPosition: (d) => d.position,
        getText: (d) => d.text,
        getPixelOffset: (d) => d.offset,
        getColor: haloColor,
        updateTriggers: { getColor: onLight },
      }),
      new TextLayer<LabelDatum>({
        id,
        data,
        coordinateSystem,
        ...LABEL_TEXT,
        // Push the text below the symbol rather than on top of it.
        getPixelOffset: (d) => [0, d.drop ?? dropPx],
        getPosition: (d) => d.position,
        getText: (d) => d.text,
        getColor: [...labelInk(color, onLight), 255],
        updateTriggers: { getColor: [color, onLight] },
      })
    );
  };

  // The selected tuple's geometry, gathered as the layers are built and drawn
  // last (below), so it sits above every layer -- GraphWindow.paintChildren
  // redraws HoeseViewer's selected object over the whole stack for the same
  // reason. Collected here rather than in a second pass because the two
  // time-dependent shapes, a moving region's face and a trip's current
  // position, are computed in this loop and nowhere else.
  const selectedGeoms: { type: string; coordinates: unknown }[] = [];

  for (const layer of layersToRender) {
    const [r, g, b] = layer.style.color;
    const s = layer.style;
    // A selection belongs to exactly one layer, and a hidden layer draws
    // nothing -- including its highlight.
    const sel = selection?.layerId === layer.id ? selection : null;

    // Only touched when the layer actually wants an icon, so a session that
    // never assigns one never builds the atlas. And never ask deck for icons
    // without one: IconLayer would fall back to auto-packing, and that throws,
    // since getIcon hands it an id rather than the {url} auto-packing expects.
    const atlas = s.icon ? iconAtlas() : null;
    const icon = atlas ? s.icon : null;
    // The point slider stays the single size control. A glyph needs more room
    // than a disc to read, and the atlas insets it inside its cell, so the icon
    // box is ~4x the circle radius: the default r=4 gives a 16px box holding a
    // 13px glyph.
    const iconPx = Math.max(12, s.pointRadius * 4);
    // How far below a symbol the *middle* of its label sits: a circle's extent
    // is its radius, an icon's is however much of it hangs under its anchor
    // (half the cell for a centred glyph, nothing for a pin standing on its
    // tip), then a gap and half a line of text.
    const labelDrop = (icon ? iconPx * iconInkBelow(icon) : s.pointRadius) + 14;
    // Typed up front: inside a conditional spread the literal has no
    // contextual type to widen against deck's Color.
    const iconColor: [number, number, number, number] = [
      r,
      g,
      b,
      Math.round(s.opacity * 255),
    ];

    if (layer.geojson) {
      if (sel) {
        for (const f of layer.geojson.features) {
          const feat = f as {
            properties?: Record<string, unknown>;
            geometry?: { type: string; coordinates: unknown };
          };
          if (feat.geometry && isSelectedFeature(feat.properties, sel))
            selectedGeoms.push(feat.geometry);
        }
      }
      deckLayers.push(
        new GeoJsonLayer({
          id: `${layer.id}-static`,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          data: layer.geojson as any,
          coordinateSystem,
          pickable: true,
          autoHighlight: true,
          highlightColor: [255, 255, 255, 90],
          stroked: true,
          filled: s.filled,
          // Only point geometry is affected; lines and polygons render the
          // same either way. The circle props below stay in place so clearing
          // the icon restores the old look with no further state.
          pointType: icon ? "icon" : "circle",
          getPointRadius: s.pointRadius,
          pointRadiusUnits: "pixels",
          ...(icon && {
            iconAtlas: atlas!.url,
            iconMapping: atlas!.mapping,
            getIcon: icon,
            getIconSize: iconPx,
            iconSizeUnits: "pixels" as const,
            getIconColor: iconColor,
          }),
          getLineWidth: s.lineWidth,
          lineWidthUnits: "pixels",
          getFillColor: [r, g, b, Math.round(s.opacity * 150)],
          getLineColor: [r, g, b, Math.round(s.opacity * 255)],
          updateTriggers: {
            getFillColor: [r, g, b, s.opacity, s.filled],
            getLineColor: [r, g, b, s.opacity],
            getPointRadius: s.pointRadius,
            getLineWidth: s.lineWidth,
            getIcon: icon,
            getIconSize: iconPx,
            getIconColor: [r, g, b, s.opacity],
          },
        })
      );
    }

    // The chosen attribute, written just below each feature so it never covers
    // the geometry it names.
    const labels = labelsById.get(layer.id);
    if (labels) {
      pushLabels(`${layer.id}-labels`, labels, labelDrop, layer.style.color);
    }

    // Moving regions: rebuild the polygon at the current instant each frame.
    const regions = regionsById.get(layer.id);
    if (regions && regions.length > 0) {
      const polys: { polygon: [number, number][][]; properties: unknown }[] = [];
      for (const region of regions) {
        const faces = facesAt(region, currentTime);
        if (faces) {
          const picked = sel && isSelectedFeature(region.properties, sel);
          for (const face of faces) {
            polys.push({ polygon: face, properties: region.properties });
            if (picked) selectedGeoms.push({ type: "Polygon", coordinates: face });
          }
        }
      }
      if (polys.length > 0) {
        deckLayers.push(
          new PolygonLayer({
            id: `${layer.id}-mregion`,
            data: polys,
            coordinateSystem,
            pickable: true,
            filled: s.filled,
            stroked: true,
            getPolygon: (d: { polygon: [number, number][][] }) => d.polygon,
            getFillColor: [r, g, b, Math.round(s.opacity * 130)],
            getLineColor: [r, g, b, Math.round(s.opacity * 255)],
            getLineWidth: s.lineWidth,
            lineWidthUnits: "pixels",
            updateTriggers: {
              getFillColor: [r, g, b, s.opacity, s.filled],
              getLineColor: [r, g, b, s.opacity],
              getLineWidth: s.lineWidth,
            },
          })
        );

        // Labelled like everything else -- the text sits in the middle of the
        // face and is rebuilt with it, so it moves as the region does.
        const attr = s.label;
        const fixed = s.labelText;
        if (attr || fixed) {
          const texts: LabelDatum[] = [];
          for (const p of polys) {
            const value = attr
              ? (p.properties as Record<string, unknown> | undefined)?.[attr]
              : fixed;
            if (value === undefined || value === null || value === "") continue;
            const at = labelAnchor({ coordinates: p.polygon });
            if (at) texts.push({ position: at, text: String(value) });
          }
          pushLabels(`${layer.id}-mregion-labels`, texts, labelDrop, s.color);
        }
      }
    }

    const trips = tripsById.get(layer.id);
    if (trips && trips.length > 0) {
      const showTrail = s.temporalMode === "trail" || s.temporalMode === "both";
      const showPoints = s.temporalMode === "points" || s.temporalMode === "both";

      if (showTrail) {
        // Faint full trajectory for context.
        deckLayers.push(
          new PathLayer({
            id: `${layer.id}-context`,
            data: trips,
            coordinateSystem,
            getPath: (d: Trip) => d.path,
            getColor: [r, g, b, 55],
            getWidth: 1,
            widthUnits: "pixels",
            widthMinPixels: 1,
            updateTriggers: { getColor: [r, g, b] },
          })
        );
        // Animated trail; lineWidth controls its thickness.
        deckLayers.push(
          new TripsLayer({
            id: `${layer.id}-trips`,
            data: trips,
            coordinateSystem,
            getPath: (d: Trip) => d.path,
            getTimestamps: (d: { timestamps: number[] }) => d.timestamps,
            getColor: [r, g, b],
            opacity: s.opacity,
            widthMinPixels: Math.max(s.lineWidth, 1),
            capRounded: true,
            jointRounded: true,
            trailLength,
            currentTime,
            fadeTrail: true,
            updateTriggers: { getColor: [r, g, b], getWidth: s.lineWidth },
          })
        );
      }

      // Outside the render-mode branches on purpose: a layer set to `trail`
      // draws no dots, and its selected trip still has to be marked. The dot is
      // what a click lands on; the whole path is what says *which* trip it is
      // once the dot is one of many.
      if (sel) {
        for (const trip of trips) {
          if (!isSelectedFeature(trip.properties, sel)) continue;
          const pos = positionAt(trip, currentTime);
          if (pos) selectedGeoms.push({ type: "Point", coordinates: pos });
          selectedGeoms.push({ type: "LineString", coordinates: trip.path });
        }
      }

      if (showPoints) {
        // Exact current positions of each moving object; pointRadius controls
        // the dot size. Recomputed each frame as currentTime advances.
        const positions: PositionDatum[] = [];
        for (const trip of trips) {
          const pos = positionAt(trip, currentTime);
          if (pos) positions.push({ position: pos, properties: trip.properties });
        }
        // The two classes must not share an id. deck matches layers across
        // renders by id alone and transfers the old layer's state to the new
        // instance without checking the class, so a Scatterplot->Icon swap on
        // one id hands the IconLayer state that has no icon manager in it.
        // Picking is unaffected: it takes the id up to the first dash.
        deckLayers.push(
          icon
            ? new IconLayer<PositionDatum>({
                id: `${layer.id}-pos-icon`,
                data: positions,
                coordinateSystem,
                pickable: true,
                iconAtlas: atlas!.url,
                iconMapping: atlas!.mapping,
                getPosition: (d) => d.position,
                // IconLayer types getIcon as an accessor function only (unlike
                // GeoJsonLayer's, which takes the id directly).
                getIcon: () => icon,
                getSize: iconPx,
                sizeUnits: "pixels",
                getColor: iconColor,
                updateTriggers: {
                  getIcon: icon,
                  getSize: iconPx,
                  getColor: iconColor,
                },
              })
            : new ScatterplotLayer<PositionDatum>({
                id: `${layer.id}-pos`,
                data: positions,
                coordinateSystem,
                pickable: true,
                getPosition: (d) => d.position,
                getFillColor: [r, g, b],
                getRadius: s.pointRadius,
                radiusUnits: "pixels",
                radiusMinPixels: s.pointRadius,
                stroked: true,
                lineWidthMinPixels: 1,
                getLineColor: [255, 255, 255, 220],
                updateTriggers: {
                  getFillColor: [r, g, b],
                  getRadius: s.pointRadius,
                },
              })
        );

        // A moving object carries its tuple's attributes too, so it is labelled
        // the same way -- the label travels with the dot. The positions are
        // already computed for the dots above, so this costs only the text.
        // A lone mpoint (`query train7`) has no attributes and rides its typed
        // caption instead.
        //
        // On top of that, every symbolic trajectory of the same tuple gets a
        // line: those are values over *time*, so they are read at the current
        // instant and the same dot says something different a second later.
        // They are always drawn -- a symbolic attribute is only in the result
        // because the query asked for it -- and they share one stack with the
        // chosen attribute rather than forming a second one, because two
        // labels at one anchor would collide and the placer would drop one.
        const attr = layer.style.label;
        const fixed = layer.style.labelText;
        const symbolic = labelSeriesById.get(layer.id);
        // Which of them to write, and whether to say which is which -- both
        // from the layers panel. A Set because this is read once per dot per
        // frame and the list is a handful of names.
        const hiddenSymbolic = new Set(layer.style.symbolicHidden);
        const prefixSymbolic = layer.style.symbolicPrefix;
        if (attr || fixed || symbolic) {
          const moving: LabelDatum[] = [];
          for (const p of positions) {
            const props = p.properties as Record<string, unknown> | undefined;
            const lines: string[] = [];
            const chosen = attr ? props?.[attr] : fixed;
            if (chosen !== undefined && chosen !== null && chosen !== "") {
              lines.push(String(chosen));
            }
            const symbolicLines: string[] = [];
            for (const s of symbolic?.get((props?._row as number) ?? 0) ?? []) {
              if (hiddenSymbolic.has(s.attr)) continue;
              const text = labelAt(s, currentTime);
              if (text) {
                symbolicLines.push(prefixSymbolic ? `${s.attr}: ${text}` : text);
              }
            }
            if (symbolicLines.length > 0 && symbolicTexts.length < 8) {
              symbolicTexts.push(symbolicLines.join(" / "));
            }
            lines.push(...symbolicLines);
            if (lines.length === 0) continue;
            moving.push({
              position: p.position,
              text: lines.join("\n"),
              // Hold the first line where a single line would sit, so a stack
              // that gains or loses one grows downwards instead of shifting.
              drop: labelDrop + ((lines.length - 1) * LABEL_LINE_PX) / 2,
            });
          }
          pushLabels(
            `${layer.id}-pos-labels`,
            moving,
            labelDrop,
            layer.style.color
          );
        }
      }
    }
  }

  // Drawn after every layer, so it is on top of all of them whatever the draw
  // order is. Deliberately *not* deck's `highlightedObjectIndex`: setting that
  // turns off `autoHighlight`, which would cost the map the hover highlight it
  // already has, and it addresses a feature by array index -- which the two
  // time-dependent shapes have no equivalent of.
  selExtent.current = geomsBBox(selectedGeoms);

  // The shape being drawn goes over everything, the selection included.
  const drawLayers = draw.layers(coordinateSystem);

  if (selectedGeoms.length > 0) {
    deckLayers.push(
      new GeoJsonLayer({
        id: "selection",
        data: {
          type: "FeatureCollection",
          features: selectedGeoms.map((geometry) => ({
            type: "Feature",
            geometry,
            properties: {},
          })),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any,
        coordinateSystem,
        // The highlight is an indicator, not an object: clicking it must fall
        // through to whatever is underneath, or the second click on a stack
        // would only ever re-pick the thing already selected.
        pickable: false,
        stroked: true,
        filled: false,
        // Two rings, light over dark, so the mark reads on both canvases -- the
        // near-black Cartesian one and a light OSM basemap. A single accent
        // outline disappears into whichever of the two is closer to it.
        getLineColor: onLight ? [17, 17, 17, 235] : [255, 255, 255, 235],
        getLineWidth: 3,
        lineWidthUnits: "pixels",
        pointType: "circle",
        getPointRadius: 9,
        pointRadiusUnits: "pixels",
        updateTriggers: { getLineColor: onLight },
      })
    );
  }

  return (
    // The mode is already visible in the projection dropdown; expose it here as
    // state (not a second label) so tests can assert it.
    <div
      ref={wrapRef}
      className="mapview"
      data-projection={projection}
      data-geographic={geographic ? "true" : "false"}
      data-basemap={basemap}
      data-on-light={onLight ? "true" : "false"}
      data-symbolic-labels={symbolicTexts.join("|")}
      data-draw-mode={draw.mode ?? ""}
      data-draw-vertices={draw.vertexCount}
      data-box-zoom={box.active ? "true" : ""}
      data-zoom={zoomLevel.toFixed(3)}
      {...draw.handlers}
      onPointerDownCapture={box.handlers.onPointerDownCapture}
      onPointerMove={(e) => {
        box.handlers.onPointerMove(e);
        draw.handlers.onPointerMove(e);
      }}
      onPointerUp={(e) => {
        box.handlers.onPointerUp(e);
        draw.handlers.onPointerUp(e);
      }}
      onPointerCancel={box.handlers.onPointerCancel}
    >
      <DeckGL
        ref={deckRef}
        views={geographic ? geoView : orthoView}
        viewState={viewState}
        onViewStateChange={(e: { viewState: VState }) => setViewState(e.viewState)}
        // While drawing, a double-click finishes the shape instead of zooming,
        // and a rectangle's drag spans it instead of panning.
        //
        // Never rotate or tilt: this is a 2D data viewer, and deck's map
        // controller would otherwise turn Shift+drag -- the box zoom gesture --
        // into a rotation whenever a press slips past the box zoom.
        controller={{
          dragRotate: false,
          touchRotate: false,
          ...(draw.mode && { doubleClickZoom: false, dragPan: draw.mode !== "rect" }),
        }}
        // deck's default resting cursor is `grab` -- an open hand, whose hot
        // spot is its middle and which covers the very feature being aimed at.
        // A plain arrow has a crisp tip, so a small point or a thin line can
        // actually be hit. Hovering something pickable still switches to the
        // hand, which now does useful work: with `autoHighlight` it says "this
        // click will land" *before* the click, rather than decorating the whole
        // canvas whether there is anything under it or not. Dragging keeps
        // `grabbing`, which is what panning looks like everywhere else.
        getCursor={({ isDragging, isHovering }) =>
          draw.mode || box.active
            ? "crosshair"
            : isDragging
              ? "grabbing"
              : isHovering
                ? "pointer"
                : "default"
        }
        layers={[...deckLayers, ...drawLayers]}
        onClick={(info: PickingInfo) => {
          // While drawing, a click is a vertex (see useDraw), not a selection.
          if (draw.mode) return;
          if (info.object && info.layer) {
            onSelect(info.layer.id.split("-")[0], info.object);
          } else {
            onSelect(null, null);
          }
        }}
        getTooltip={({ object }) => {
          if (draw.mode) return null;
          const props = (object as { properties?: Record<string, unknown> })
            ?.properties;
          if (!props) return null;
          const text = Object.entries(props)
            .filter(([k]) => !k.startsWith("_")) // hide internal _attr/_layer
            .map(([k, v]) => `${k}: ${v}`)
            .join("\n");
          return text ? { text } : null;
        }}
      >
        {geographic && BASEMAPS[basemap].style && (
          <BaseMap
            reuseMaps
            workerUrl={maplibreWorkerUrl}
            mapStyle={BASEMAPS[basemap].style}
          />
        )}
      </DeckGL>
      {/* How the map is drawn, in one row. One row and not a stack: below 520px
          the layers panel becomes a full-width band immediately underneath,
          sized to clear exactly one row of controls. */}
      <div className="map-ctl">
        <div className="projection-ctl">
          <select
            value={projection}
            onChange={(e) => onProjectionChange(e.target.value as Projection)}
            title="Coordinate projection for the map"
            aria-label="Projection"
          >
            {(Object.keys(PROJECTION_LABEL) as Projection[]).map((p) => (
              <option key={p} value={p}>
                {PROJECTION_LABEL[p]}
              </option>
            ))}
          </select>
        </div>
        {/* Only in geographic mode: in Cartesian there is no basemap to pick,
            and a permanently disabled dropdown is worse than an absent one. */}
        {geographic && (
          <div className="basemap-ctl">
            <select
              value={basemap}
              onChange={(e) => {
                const next = e.target.value as BasemapId;
                setBasemap(next);
                saveBasemap(next);
              }}
              title="Basemap drawn under the data"
              aria-label="Basemap"
            >
              {(Object.keys(BASEMAPS) as BasemapId[]).map((b) => (
                <option key={b} value={b}>
                  {BASEMAPS[b].label}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>
      {box.box && wrapRef.current && (() => {
        const w = wrapRef.current.getBoundingClientRect();
        const b = box.box;
        return (
          <div
            className="zoom-box"
            style={{
              left: Math.min(b.x0, b.x1) - w.left,
              top: Math.min(b.y0, b.y1) - w.top,
              width: Math.abs(b.x1 - b.x0),
              height: Math.abs(b.y1 - b.y0),
            }}
          />
        );
      })()}
      {box.active && !draw.mode && (
        <div className="draw-hint" role="status">
          <span>Drag a box to zoom in · Esc cancels</span>
        </div>
      )}
      {draw.mode && (
        <div className="draw-hint" role="status">
          <span>{draw.hint}</span>
          {draw.warning && <span className="draw-warn">{draw.warning}</span>}
        </div>
      )}
      {onDrawn && drawOpen && (
        <div className="draw-ctl" role="group" aria-label="Draw a query shape">
          {DRAW_TOOLS.map((t) => (
            <button
              key={t.type}
              className={draw.mode === t.type ? "active" : undefined}
              aria-pressed={draw.mode === t.type}
              onClick={() => draw.setMode(t.type)}
              title={t.title}
              aria-label={t.title}
              data-draw={t.type}
            >
              {t.glyph}
            </button>
          ))}
          {(draw.mode === "line" || draw.mode === "region") && (
            <button
              className="draw-finish"
              disabled={!draw.canFinish}
              onClick={draw.finish}
              title="Finish the shape (Enter)"
              aria-label="Finish the shape"
            >
              ✓
            </button>
          )}
        </div>
      )}
      <div className="zoom-ctl">
        <button onClick={() => zoomBy(0.6)} title="Zoom in" aria-label="Zoom in">
          +
        </button>
        <button onClick={() => zoomBy(-0.6)} title="Zoom out" aria-label="Zoom out">
          −
        </button>
        <button
          className={"zoom-box-toggle" + (box.active ? " active" : "")}
          onClick={() => {
            // One plain-drag mode at a time: leave drawing for box zoom.
            if (!box.active) {
              draw.cancel();
              setDrawOpen(false);
            }
            box.toggle();
          }}
          title="Zoom to a box (Shift+drag)"
          aria-label="Zoom to a box"
          aria-pressed={box.active}
        >
          ⬚
        </button>
        <button
          onClick={recenter}
          title="Fit to data"
          aria-label="Fit the view to the data"
          className="zoom-fit"
        >
          ⤢
        </button>
        {/* Last in the column and the same size as its neighbours; the shape
            types open in a row to its left, level with it. */}
        {onDrawn && (
          <button
            className={"draw-toggle" + (drawOpen ? " active" : "")}
            onClick={() => {
              if (drawOpen) draw.cancel();
              else box.cancel();
              setDrawOpen(!drawOpen);
            }}
            title={drawOpen ? "Close the draw tools" : "Draw a query shape"}
            aria-label={drawOpen ? "Close the draw tools" : "Draw a query shape"}
            aria-expanded={drawOpen}
          >
            ✎
          </button>
        )}
      </div>
    </div>
  );
}
