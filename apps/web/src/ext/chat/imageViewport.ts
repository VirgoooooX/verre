export type Point = {x: number; y: number};
export type Size = {width: number; height: number};
export type Pose = Point & {scale: number};
export const fitPose: Pose = {x: 0, y: 0, scale: 1};

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
export function fitImage(image: Size, viewport: Size): Size {
  if (!image.width || !image.height) return {width: 0, height: 0};
  const f = Math.min(1, Math.max(1, viewport.width - 48)/image.width, Math.max(1, viewport.height - 48)/image.height);
  return {width: image.width*f, height: image.height*f};
}
export function clampPose(pose: Pose, fitted: Size, viewport: Size): Pose {
  const scale = clamp(pose.scale, 1, 16);
  if (scale === 1) return fitPose;
  const x = Math.max(0, (fitted.width*scale - viewport.width)/2);
  const y = Math.max(0, (fitted.height*scale - viewport.height)/2);
  return {scale, x: x ? clamp(pose.x,-x,x) : 0, y: y ? clamp(pose.y,-y,y) : 0};
}
export function zoomAt(pose: Pose, scale: number, from: Point, to: Point, fitted: Size, viewport: Size): Pose {
  const next = clamp(scale,1,16);
  const ratio = next/pose.scale;
  return clampPose({scale:next, x:to.x-(from.x-pose.x)*ratio, y:to.y-(from.y-pose.y)*ratio}, fitted, viewport);
}
export function gesture(pose: Pose, before: Point[], after: Point[], fitted: Size, viewport: Size): Pose {
  if (!before.length || before.length !== after.length) return pose;
  if (before.length === 1) return clampPose({scale:pose.scale, x:pose.x+after[0]!.x-before[0]!.x, y:pose.y+after[0]!.y-before[0]!.y},fitted,viewport);
  const mid = (p: Point[]) => ({x:(p[0]!.x+p[1]!.x)/2,y:(p[0]!.y+p[1]!.y)/2});
  const span = (p: Point[]) => Math.hypot(p[0]!.x-p[1]!.x,p[0]!.y-p[1]!.y);
  return zoomAt(pose, pose.scale*span(after)/Math.max(1,span(before)),mid(before),mid(after),fitted,viewport);
}
