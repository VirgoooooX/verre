import { describe,expect,it,vi } from "vitest";
import { interactiveScope, resolveAsset, loadInteractiveAssets, INTERACTIVE_LIMIT } from "./interactiveHtml";

describe("trusted HTML resource boundary",()=>{
  const scope={cwd:"C:/Work/Fixture",path:".run/preview/button/index.html"};
  it("uses registered project and keeps sibling paths inside it",()=>{
    expect(interactiveScope("", "C:\\Work\\Fixture\\.run\\preview\\button\\index.html", [scope.cwd])).toEqual(scope);
    expect(interactiveScope(scope.cwd, "./"+scope.path, [scope.cwd])).toEqual(scope);
    expect(interactiveScope(scope.cwd, scope.path, [])).toBeNull();
    expect(resolveAsset(scope.path,"../button-v2/press.png")).toBe(".run/preview/button-v2/press.png");
    for(const path of ["../../../../outside.png","https://x.test/1.png","\\\\host\\a.png","/etc/a.png","C:/a.png","foo%2fbar.png","../.git/config.js","private.env","../secrets.js","../credentials/x.js","../.env.js","index.html","x.svg","x.js?secret"])expect(resolveAsset(scope.path,path)).toBeNull();
  });
  it("requests only explicitly approved paths and respects read failures",async()=>{
    const read=vi.fn(async(_cwd:string,path:string)=>({path,resolvedPath:path,sizeBytes:2,content:{kind:"text" as const,text:"ok",language:null,truncated:false}}));
    const signal=new AbortController().signal;
    const resources=await loadInteractiveAssets(scope,["../style.css","../style.css"],read,signal);
    expect(read).toHaveBeenCalledExactlyOnceWith(scope.cwd,".run/preview/style.css");
    expect(Object.keys(resources)).toEqual([".run/preview/style.css"]);
    const rejected=vi.fn().mockRejectedValue(new Error("not shared"));
    await expect(loadInteractiveAssets(scope,["../lib.js"],rejected,signal)).rejects.toThrow("not shared");
    const outside=vi.fn();
    await expect(loadInteractiveAssets(scope,["../../../../x.js"],outside,signal)).rejects.toThrow("outside project");
    expect(outside).not.toHaveBeenCalled();
    const oversized=vi.fn(async(_cwd:string,path:string)=>({path,resolvedPath:path,sizeBytes:INTERACTIVE_LIMIT+1,content:{kind:"text" as const,text:"x",language:null,truncated:false}}));
    await expect(loadInteractiveAssets(scope,["../lib.js"],oversized,signal)).rejects.toThrow("16 MiB");
    const truncated=vi.fn(async(_cwd:string,path:string)=>({path,resolvedPath:path,sizeBytes:1,content:{kind:"text" as const,text:"x",language:null,truncated:true}}));
    await expect(loadInteractiveAssets(scope,["../lib.js"],truncated,signal)).rejects.toThrow("Unsupported");
    const abort=new AbortController();abort.abort();await expect(loadInteractiveAssets(scope,["../lib.js"],outside,abort.signal)).rejects.toThrow("Cancelled");
    expect(outside).not.toHaveBeenCalled();
  });
});
