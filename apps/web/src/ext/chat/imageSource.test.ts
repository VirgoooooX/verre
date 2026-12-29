import { acquireImage, imageFailure, invalidateHostImages } from "./inlineImageResource";
import { afterEach, describe, expect, it, vi } from "vitest";
import { base64Image, IMAGE_BYTES, isImageAddress, networkImage, pathIdentity, publicImageUrl, rasterType, sourceFor } from "./imageSource";

const {request} = vi.hoisted(() => ({request: vi.fn()}));
vi.mock("~/api/client", () => ({ client: () => ({request}), isMock: true }));
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
afterEach(() => { vi.unstubAllGlobals(); invalidateHostImages(); request.mockReset(); });
describe("assistant image sources", () => {
  it("uses one host source for project, hidden outputs, external and native images, without client ACLs", () => {
    const thread = "codex:e9b7199b-593a-49f4-9739-dd841583c31d";
    const context = {cwd:"L:/Web/Atmosphere Desktop", home:"C:/Users/Example",windows:true};
    for (const path of [
      "L:/Web/Atmosphere Desktop/.run/sky-before-day.png",
      "L:/Web/Atmosphere Desktop/.run/sky-after-day.png",
      "L:/Web/Atmosphere Desktop/.run/sky-after-night.png",
      "L:/Web/Atmosphere/Atmosphere-D1/png/atmosphere-2048.png",
      "C:/Users/Example/Desktop/Exports/01 我的壁纸.PNG",
      "C:/Users/Example/.codex/generated_images/e9b7199b-593a-49f4-9739-dd841583c31d/exec-5314eab6-d6a2-4675-88ea-9dbefddc7fc4.png",
      "./out/a.png","../other/a.png",".git/p.png","//host/share/p.png",
    ]) {
      expect(sourceFor(path,path,thread,context)).toEqual({kind:"host",threadId:thread,path,identity:pathIdentity(path,context)});
      expect(sourceFor(path,path,null,context)).toBeNull();
    }
    for (const agent of ["pi", "claude", "agy", "custom"]) expect(sourceFor("result.png","result.png",agent+":one",context)?.kind).toBe("host");
  });
  it("normalizes ordinary aliases only for resource identity, retaining original RPC spelling", () => {
    const context = {cwd:"L:/Web/Atmosphere Desktop", home:"C:/Users/Example",windows:true};
    const p = "l:\\web\\Atmosphere Desktop\\.run\\Sky.png";
    expect(pathIdentity(p,context)).toEqual(pathIdentity("./.run/sky.PNG",context));
    expect(pathIdentity("~/Desktop/file.png",context)).toEqual(pathIdentity("C:/Users/Example/Desktop/file.png",context));
    expect(pathIdentity("../secret.png",context)).toBe("../secret.png");
    expect(pathIdentity("/home/u/Foo.png",{windows:false})).not.toEqual(pathIdentity("/home/u/foo.png",{windows:false}));
  });
  it("shares one host RPC for the same row and ordinary aliases, and re-checks after revocation", async () => {
    const context = {cwd:"L:/Web/demo",windows:true};
    const a = sourceFor("./.run/sky.png","./.run/sky.png","pi:one",context)!;
    const b = sourceFor("L:/Web/demo/.run/sky.png","L:/Web/demo/.run/sky.png","pi:one",context)!;
    request.mockResolvedValueOnce({status:"ready",file:{path:".run/sky.png",resolvedPath:".run/sky.png",sizeBytes:atob(png).length,content:{kind:"image",mimeType:"image/png",base64:png}}})
      .mockResolvedValueOnce({status:"unavailable",reason:"not_shared"});
    const first = acquireImage(a); const second = acquireImage(b);
    expect((await first.ready).url).toBe((await second.ready).url);
    expect(request).toHaveBeenCalledExactlyOnceWith("imagePreview.read",{threadId:"pi:one",path:"./.run/sky.png"});
    const revoke = vi.spyOn(URL,"revokeObjectURL");
    invalidateHostImages();
    await Promise.resolve();
    expect(revoke).toHaveBeenCalled();
    const next = acquireImage(a);
    expect(await next.ready.catch(imageFailure)).toBe("not_shared");
    expect(request).toHaveBeenCalledTimes(2);
    first.release();second.release();next.release();revoke.mockRestore();
  });
  it("retries an exact structured failure instead of caching a denial forever", async () => {
    const source = sourceFor("gone.png","gone.png","pi:one")!;
    request.mockResolvedValueOnce({status:"unavailable",reason:"missing"})
      .mockResolvedValueOnce({status:"ready",file:{path:"gone.png",resolvedPath:"gone.png",sizeBytes:atob(png).length,content:{kind:"image",mimeType:"image/png",base64:png}}});
    const first = acquireImage(source);
    expect(await first.ready.catch(imageFailure)).toBe("missing");
    first.release();
    const second = acquireImage(source,true);
    expect((await second.ready).blob.type).toBe("image/png");
    expect(request).toHaveBeenCalledTimes(2);
    second.release();
  });
  it("does not publish an in-flight raster when its host access epoch is invalidated", async () => {
    const source = sourceFor("secret.png","secret.png","pi:one")!;
    let resolve!: (value: unknown) => void;
    request.mockImplementationOnce(() => new Promise(r => {resolve = r;}));
    const create = vi.spyOn(URL,"createObjectURL");
    const handle = acquireImage(source);
    const result = handle.ready.catch(imageFailure);
    invalidateHostImages();
    resolve({status:"ready",file:{path:"secret.png",resolvedPath:"secret.png",sizeBytes:atob(png).length,content:{kind:"image",mimeType:"image/png",base64:png}}});
    expect(await result).toBe("read_failed");
    expect(create).not.toHaveBeenCalled();
    handle.release();create.mockRestore();
  });
  it.each(["missing","not_shared","unsafe","unsupported","too_large","read_failed","source_unavailable"] as const)("preserves host diagnostic: %s", async reason => {
    const source = sourceFor("result.png","result.png","pi:one")!;
    request.mockResolvedValueOnce({status:"unavailable",reason});
    const handle = acquireImage(source);
    expect(await handle.ready.catch(imageFailure)).toBe(reason);
    handle.release();
  });
  it("identifies explicit raster links, query parameters and data without treating documents as images", () => {
    expect(isImageAddress("https://images.example.com/hello%20file.JpEg?x=y#photo")).toBe(true);
    expect(isImageAddress("./工作/场景.AVIF")).toBe(true);
    expect(isImageAddress("https://images.example.com/file.txt?img=p.png")).toBe(false);
    expect(isImageAddress("https://images.example.com/file.svg")).toBe(false);
    expect(sourceFor("data:image/svg+xml;base64,AAAA", null,null)).toBeNull();
    expect(sourceFor("https://images.example.com/file.svg",null,null)).toBeNull();
  });
  it("never automatically requests private or credential-bearing URL literals", () => {
    for (const url of ["http://images.example.com/p.png","https://127.0.0.1/p.png","https://[::1]/p.png","https://box.local/p.png","https://user@images.example.com/p.png","https://home:8080/p","//images.example.com/p","file:///x.png","blob:unused","javascript:void(0)"]) expect(publicImageUrl(url)).toBeNull();
  });
  it("checks actual bytes, MIME and size independently", () => {
    expect(base64Image("data:image/png;base64,"+png).type).toBe("image/png");
    expect(() => base64Image("data:image/jpeg;base64,"+png)).toThrow();
    expect(() => base64Image("data:image/png;base64,"+"A".repeat(4*Math.ceil(IMAGE_BYTES/3)+4))).toThrow();
    expect(rasterType(Uint8Array.from([0,0,0,24,...new TextEncoder().encode("ftypmif1"),0,0,0,0,...new TextEncoder().encode("mif1avif")]))).toBe("image/avif");
    expect(rasterType(new TextEncoder().encode("RIFF1234WAVE"))).toBeNull();
  });
  it("coalesces a near-immediate remount of the same asset, then revokes its URL", async () => {
    const url = "https://images.example.org/once.png";
    const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0));
    const fetcher = vi.fn().mockImplementation(() => Promise.resolve(new Response(bytes, {headers:{"content-type":"image/png"}})));
    vi.stubGlobal("fetch", fetcher);
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    vi.useFakeTimers();
    try {
      const a = acquireImage({kind:"network",url}); const first = await a.ready; a.release();
      await vi.advanceTimersByTimeAsync(130);
      const b = acquireImage({kind:"network",url}); expect((await b.ready).url).toBe(first.url);
      expect(fetcher).toHaveBeenCalledTimes(1); b.release();
      await vi.advanceTimersByTimeAsync(351); expect(revoke).toHaveBeenCalledWith(first.url);
    } finally { vi.useRealTimers(); revoke.mockRestore(); }
  });
  it("uses CORS, no cookies/referrer, no redirects or disk cache; stops oversized streams", async () => {
    const signal = new AbortController().signal;
    const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0));
    const url = "https://images.example.org/report.png";
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(bytes, {headers:{"content-type":"image/png"}}))
      .mockResolvedValueOnce(new Response(new Uint8Array(IMAGE_BYTES+1), {headers:{"content-type":"image/png"}}))
      .mockResolvedValueOnce(new Response("text", {headers:{"content-type":"text/html"}}));
    vi.stubGlobal("fetch",fetcher);
    expect((await networkImage(url,signal)).size).toBe(bytes.length);
    expect(fetcher.mock.calls[0]).toEqual([url, expect.objectContaining({signal,credentials:"omit",referrerPolicy:"no-referrer",mode:"cors",redirect:"error",cache:"no-store"})]);
    await expect(networkImage(url,signal)).rejects.toThrow();
    await expect(networkImage(url,signal)).rejects.toThrow();
  });
});
