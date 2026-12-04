import { useEffect, useRef, useState } from "react";

// Zooming to a rectangle dragged on the map -- HoeseViewer's zoom box, in the
// form web maps settled on: Shift+drag at any time (Leaflet, OpenLayers and
// MapLibre all do that), or one drag after pressing the toolbar button, for
// touch screens and for anyone who does not know the shortcut.
//
// The box lives in screen pixels (client coordinates) throughout. Zooming to it
// is then a scale factor and a centre, the same for the Cartesian and the Web
// Mercator view, and drawing it is a plain div rather than a deck layer, so a
// pointer move re-renders one element instead of every layer on the map.

export interface PixelBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Smaller than this either way is a click or a tremor, not a box. */
const MIN_PX = 8;

/**
 * @param onZoom called with a finished box, in client coordinates.
 * @param onMap whether a pointer target is the map itself rather than one of
 *   the controls lying over it.
 * @param enabled false while drawing: a rect is drawn by dragging too.
 */
export function useBoxZoom(
  onZoom: (box: PixelBox) => void,
  onMap: (target: Element) => boolean,
  enabled: boolean
) {
  // The button's one-shot mode. Shift+drag works without it.
  const [active, setActive] = useState(false);
  // A ref next to the state, as in useDraw: a quick drag can end before the
  // render that would have seen it start.
  const boxRef = useRef<PixelBox | null>(null);
  const [box, setBoxState] = useState<PixelBox | null>(null);
  const setBox = (b: PixelBox | null) => {
    boxRef.current = b;
    setBoxState(b);
  };

  const cancel = () => {
    setBox(null);
    setActive(false);
  };

  // Drawing and box zoom both own a plain drag; starting to draw ends this.
  useEffect(() => {
    if (!enabled) cancel();
  }, [enabled]);

  // Esc gives up on the box, and on the mode -- never while typing somewhere.
  useEffect(() => {
    if (!active && !box) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable))
        return;
      e.preventDefault();
      cancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const handlers = {
    // The capture phase, so deck never sees the press and never starts a pan.
    // Flipping deck's `controller` prop instead would only apply a render
    // later, by which time a quick drag has already panned the map.
    onPointerDownCapture: (e: React.PointerEvent) => {
      if (!enabled || e.button !== 0 || !(active || e.shiftKey)) return;
      if (!onMap(e.target as Element)) return;
      e.stopPropagation();
      // Shift+drag would otherwise select text across the page.
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      setBox({ x0: e.clientX, y0: e.clientY, x1: e.clientX, y1: e.clientY });
    },
    onPointerMove: (e: React.PointerEvent) => {
      const b = boxRef.current;
      if (b) setBox({ ...b, x1: e.clientX, y1: e.clientY });
    },
    onPointerUp: (e: React.PointerEvent) => {
      const b = boxRef.current;
      if (!b) return;
      const end = { ...b, x1: e.clientX, y1: e.clientY };
      setBox(null);
      // Too small to mean anything: nothing happens, and the button's mode
      // stays on so the next attempt does not need another press.
      if (Math.abs(end.x1 - end.x0) < MIN_PX || Math.abs(end.y1 - end.y0) < MIN_PX) return;
      setActive(false);
      onZoom(end);
    },
    onPointerCancel: () => setBox(null),
  };

  return {
    active,
    toggle: () => {
      setBox(null);
      setActive((a) => !a);
    },
    cancel,
    /** The box being dragged, in client coordinates, or null. */
    box,
    handlers,
  };
}
