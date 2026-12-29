import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type SyntheticEvent } from "react";
import { clampPose, fitImage, fitPose, gesture, zoomAt, type Point, type Pose, type Size } from "./imageViewport";

export function useImageViewport(identity: object | null, interactive: boolean) {
  const [node, ref] = useState<HTMLDivElement | null>(null);
  const [image, setImage] = useState<Size>({width:0,height:0});
  const [viewport, setViewport] = useState<Size>({width:0,height:0});
  const [pose, setPose] = useState<Pose>(fitPose);
  const current = useRef(pose);
  const pointers = useRef(new Map<number, Point>());
  const moved = useRef(false);
  const start = useRef<Point | null>(null);
  const startOnImage = useRef(false);
  const fitted = fitImage(image, viewport);
  const dimensions = useRef({fitted,viewport});
  dimensions.current = {fitted,viewport};
  const update = (next:Pose) => { current.current = next; setPose(next); };
  useLayoutEffect(() => {
    update(fitPose);
    setImage({width:0,height:0});
    pointers.current.clear();
  }, [identity]);
  useEffect(() => {
    if (!identity || !node) return;
    const measure = () => {
      const rect = node.getBoundingClientRect();
      setViewport({width:rect.width,height:rect.height});
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    const wheel = (e:WheelEvent) => {
      e.preventDefault();
      if (!interactive) return;
      const rect = node.getBoundingClientRect();
      const at = {x:e.clientX-rect.left-rect.width/2,y:e.clientY-rect.top-rect.height/2};
      const delta = e.deltaY*(e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? rect.height : 1);
      const {fitted,viewport} = dimensions.current;
      update(zoomAt(current.current,current.current.scale*Math.exp(-delta*.002),at,at,fitted,viewport));
    };
    node.addEventListener("wheel",wheel,{passive:false});
    return () => { observer.disconnect(); node.removeEventListener("wheel",wheel); pointers.current.clear(); };
  }, [identity, node, interactive]);
  useEffect(() => {
    update(clampPose(current.current,fitted,viewport));
    // Dimensions are the only inputs; pose updates do not trigger this effect.
  }, [fitted.width,fitted.height,viewport.width,viewport.height]);

  function point(e:PointerEvent<HTMLDivElement>): Point {
    const rect = e.currentTarget.getBoundingClientRect();
    return {x:e.clientX-rect.left-rect.width/2,y:e.clientY-rect.top-rect.height/2};
  }
  const actualScale = image.width / Math.max(1,fitted.width);
  const zoomInLabel: "image.actualSize" | "inlineImage.zoomIn" = actualScale > 1.0001 ? "image.actualSize" : "inlineImage.zoomIn";
  function toggle(at:Point={x:0,y:0}) {
    if (!interactive) return;
    const p = current.current;
    update(p.scale > 1 ? fitPose : zoomAt(p,actualScale > 1.0001 ? actualScale : 2,at,at,fitted,viewport));
  }
  function onPointerDown(e:PointerEvent<HTMLDivElement>) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (pointers.current.size >= 2) return;
    const p=point(e);
    if (!pointers.current.size) {
      moved.current=false; start.current=p;
      startOnImage.current=e.target instanceof HTMLImageElement;
    } else moved.current=true;
    pointers.current.set(e.pointerId,p);
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function onPointerMove(e:PointerEvent<HTMLDivElement>) {
    if (!pointers.current.has(e.pointerId)) return;
    const before=[...pointers.current.values()];
    const p=point(e);
    if (start.current && Math.hypot(p.x-start.current.x,p.y-start.current.y)>4) moved.current=true;
    pointers.current.set(e.pointerId,p);
    if (interactive) update(gesture(current.current,before,[...pointers.current.values()],fitted,viewport));
  }
  function finish(e:PointerEvent<HTMLDivElement>, close:()=>void, cancelled=false) {
    if (!pointers.current.delete(e.pointerId)) return;
    if (cancelled) moved.current=true;
    if (!pointers.current.size && !moved.current && !cancelled) {
      if (startOnImage.current) toggle(point(e)); else close();
    }
  }
  function loaded(e:SyntheticEvent<HTMLImageElement>) {
    setImage({width:e.currentTarget.naturalWidth,height:e.currentTarget.naturalHeight});
  }
  return {ref, pose, fitted, zoomInLabel, toggle, loaded, onPointerDown, onPointerMove, finish};
}
