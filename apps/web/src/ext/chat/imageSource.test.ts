import { acquireImage } from "./inlineImageResource";
import { afterEach, describe, expect, it, vi } from "vitest";
import { base64Image, imageArtifactCandidate, IMAGE_BYTES, isImageAddress, nativeImageCandidate, networkImage, publicImageUrl, rasterType, sourceFor, workspaceTarget } from "./imageSource";

vi.mock("~/api/client", () => ({ client: () => ({}) }));
const projects = [{path:"L:/Web/demo"}, {path:"C:/Users/Example/Desktop/Exports"}];
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
afterEach(() => vi.unstubAllGlobals());
describe("assistant image sources", () => {
  it("resolves encoded/local filenames only against a trusted workspace", () => {
    expect(workspaceTarget("l:\\web\\DEMO\\中文 图.PNG","L:/Web/demo",projects)).toEqual({cwd:"L:/Web/demo",path:"中文 图.PNG"});
    expect(workspaceTarget("../assets/p.webp","L:/Web/demo/src",projects)).toEqual({cwd:"L:/Web/demo",path:"assets/p.webp"});
    expect(workspaceTarget("../other/a.jpg","L:/Web/demo",projects)).toBeNull();
    expect(workspaceTarget("./out/a.gif","/home/u/W",[])).toEqual({cwd:"/home/u/W",path:"out/a.gif"});
    const off = "C:/Users/Example/Desktop/Exports/local.png";
    expect(workspaceTarget(off,"L:/Web/demo",projects)).toBeNull();
    expect(workspaceTarget(off,"L:/Web/demo",projects,true)).toEqual({cwd:projects[1]!.path,path:"local.png"});
    for (const path of ["//server/s/p.png","\\\\server\\s\\p.png","C:/private.png","C:foo.png",".git/p.png",".cache/a.png","thing.png:alt","N:\\d\\p.png"])
      expect(workspaceTarget(path,"L:/Web/demo",projects)).toBeNull();
  });
  it("limits output-folder images to the owning registered project, including nested output paths", () => {
    const folder = "C:/Users/Example/Desktop/Atmosphere 设置设计";
    const grants = [{project: projects[0]!.path, directory:folder}];
    const path = folder + "/晴空第二版字体优化/01 我的壁纸.PNG";
    expect(imageArtifactCandidate(path, projects[0]!.path, projects)?.directory).toBe(folder);
    expect(sourceFor(path,path,projects[0]!.path,projects,grants)).toEqual({kind:"artifact",project:projects[0]!.path,path});
    expect(sourceFor(path,path,projects[0]!.path,projects,[])).toBeNull();
    expect(sourceFor(path,path,"L:/Web/other",[...projects,{path:"L:/Web/other"}],grants)).toBeNull();
    expect(sourceFor(path,path,"L:/Web/demo/sub",[...projects,{path:"L:/Web/demo/sub"}],grants)).toBeNull();
    for (const bad of [folder + "-other/1.png", folder + "/../private.png", folder + "/.ssh/p.png",
      folder + "/foo.png:stream", folder + "/foo.svg", "//host/share/foo.png"])
      expect(sourceFor(bad,bad,projects[0]!.path,projects,grants)).toBeNull();
    expect(sourceFor(path,path,"L:/Web/demo/src",projects,grants)?.kind).toBe("artifact");
  });
  it("passes only a real row identity to the host native resolver, with workspace and grants taking precedence", () => {
    const thread = "codex:e9b7199b-593a-49f4-9739-dd841583c31d";
    const path = "C:/Users/Example/.codex/generated_images/e9b7199b-593a-49f4-9739-dd841583c31d/exec-5314eab6-d6a2-4675-88ea-9dbefddc7fc4.png";
    expect(sourceFor(path,path,projects[0]!.path,projects,[],thread)).toEqual({kind:"native",threadId:thread,path});
    expect(sourceFor(path,path,projects[0]!.path,projects,[])).toBeNull();
    // The web candidate does not invent permission based on an image path; the host decides.
    const pi = "pi:one";
    expect(sourceFor(path,path,projects[0]!.path,projects,[],pi)).toEqual({kind:"native",threadId:pi,path});
    expect(sourceFor("./out/a.png","./out/a.png",projects[0]!.path,projects,[],pi)?.kind).toBe("local");
    const output = "C:/Users/Example/Desktop/Exports/local.png";
    expect(sourceFor(output,output,projects[0]!.path,projects,[{project:projects[0]!.path,directory:projects[1]!.path}],pi)?.kind).toBe("artifact");
    for (const bad of ["//host/share/p.png","C:/a/../private.png","C:/p.png:stream", "C:/p.svg", "./outside.png"])
      expect(nativeImageCandidate(bad,thread)).toBeNull();
    expect(nativeImageCandidate("/home/example/.codex-custom/generated_images/e9b7199b-593a-49f4-9739-dd841583c31d/exec-5314eab6-d6a2-4675-88ea-9dbefddc7fc4.png",thread)?.kind).toBe("native");
  });
  it("identifies explicit raster links, query parameters and data without treating documents as images", () => {
    expect(isImageAddress("https://images.example.com/hello%20file.JpEg?x=y#photo")).toBe(true);
    expect(isImageAddress("./工作/场景.AVIF")).toBe(true);
    expect(isImageAddress("https://images.example.com/file.txt?img=p.png")).toBe(false);
    expect(isImageAddress("https://images.example.com/file.svg")).toBe(false);
    expect(sourceFor("data:image/svg+xml;base64,AAAA", null,null,[])).toBeNull();
    expect(sourceFor("https://images.example.com/file.svg",null,null,[])).toBeNull();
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
