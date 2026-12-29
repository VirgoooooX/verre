import { describe, expect, it } from "vitest";
import { clampPose, fitImage, fitPose, gesture, zoomAt } from "./imageViewport";

const viewport = {width:400,height:300};
const fitted = {width:350,height:200};
describe("lightbox gesture geometry",()=>{
  it("fits proportionately and never enlarges a small image on open",()=>{
    expect(fitImage({width:4000,height:2000},viewport)).toEqual({width:352,height:176});
    expect(fitImage({width:10,height:10},viewport)).toEqual({width:10,height:10});
  });
  it("clamps both axes symmetrically at a zoom",()=>{
    expect(clampPose({scale:3,x:999,y:999},fitted,viewport)).toEqual({scale:3,x:325,y:150});
    expect(clampPose({scale:3,x:-999,y:-999},fitted,viewport)).toEqual({scale:3,x:-325,y:-150});
    expect(clampPose({scale:1,x:-99,y:99},fitted,viewport)).toEqual(fitPose);
  });
  it("keeps the midpoint anchored, including translation during a two-pointer pinch",()=>{
    const before=[{x:-50,y:10},{x:50,y:10}],after=[{x:-70,y:20},{x:130,y:20}];
    const next=gesture(fitPose,before,after,fitted,viewport);
    expect(next).toEqual({scale:2,x:30,y:0});
    expect(gesture(next,[after[0]!],[{x:-60,y:30}],fitted,viewport)).toEqual({scale:2,x:40,y:10});
  });
  it("supports scroll zoom and zoom reversal anchored on the cursor",()=>{
    const at={x:25,y:15};
    const p=zoomAt(fitPose,3,at,at,fitted,viewport);
    expect(p).toEqual({scale:3,x:-50,y:-30});
    expect(zoomAt(p,1,at,at,fitted,viewport)).toEqual(fitPose);
  });
  it("cannot translate a dimension smaller than the viewport",()=>{
    expect(clampPose({scale:2,x:20,y:-20},{width:350,height:100},viewport)).toEqual({scale:2,x:20,y:0});
  });
});
