import { afterEach, describe, expect, it, vi } from "vitest";
import { hostImage, HOST_THUMBNAIL_BYTES, HOST_ORIGINAL_BYTES } from "./hostImage";
import { acquireImage, imageFailure, invalidateHostImages } from "./inlineImageResource";

vi.mock("~/api/client", () => ({isMock:false,client:() => { throw Error("Unexpected RPC"); }}));
vi.mock("~/api/session", () => ({getSession: () => "test-session"}));
const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="),c=>c.charCodeAt(0));
const source = {kind:"host" as const,threadId:"codex:one",path:"./output.png",identity:"./output.png"};
const response = (bytes:Uint8Array<ArrayBuffer>=png) => new Response(bytes,{headers:{"content-type":"image/png"}});
afterEach(()=>{invalidateHostImages();vi.unstubAllGlobals();});
describe("binary host image delivery",()=>{
  it("requests thumbnail first and an independent exact original only when explicitly acquired", async()=>{
    const original=new Uint8Array(5*1024*1024);original.set(png);
    const fetcher=vi.fn().mockResolvedValueOnce(response()).mockResolvedValueOnce(response(original));
    vi.stubGlobal("fetch",fetcher);
    const preview=acquireImage(source);
    expect((await preview.ready).blob.size).toBe(png.length);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [path,opts]=fetcher.mock.calls[0]!;
    expect(path).toContain("variant=thumbnail");
    expect(opts.headers.authorization).toBe("Bearer test-session");
    expect(opts).toMatchObject({credentials:"same-origin",redirect:"error",cache:"no-store"});
    const full=acquireImage(source,false,"original");
    const b=await full.ready;
    expect(fetcher.mock.calls[1]![0]).toContain("variant=original");
    expect(new Uint8Array(await crypto.subtle.digest("SHA-256",await b.blob.arrayBuffer()))).toEqual(new Uint8Array(await crypto.subtle.digest("SHA-256",original)));
    full.release();preview.release();
  });
  it("distinguishes converted display from original bytes", async()=>{
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(png,{
      headers:{"content-type":"image/png","x-verre-image-converted":"true","x-verre-image-source-sha256":"a".repeat(64)}
    })));
    const full=acquireImage(source,false,"original");
    expect((await full.ready)).toMatchObject({converted:true,sourceSha256:"a".repeat(64)});
    full.release();
  });
  it("enforces response bounds and reports a structured denial",async()=>{
    const fetcher=vi.fn()
      .mockResolvedValueOnce(new Response(png,{headers:{"content-type":"image/png","content-length":String(HOST_THUMBNAIL_BYTES+1)}}))
      .mockResolvedValueOnce(response(new Uint8Array(HOST_THUMBNAIL_BYTES+1)))
      .mockResolvedValueOnce(new Response(png,{headers:{"content-type":"image/png","content-length":String(HOST_ORIGINAL_BYTES+1)}}))
      .mockResolvedValueOnce(new Response(null,{status:403,headers:{"X-Verre-Image-Error":"not_shared"}}));
    vi.stubGlobal("fetch",fetcher);
    const signal=new AbortController().signal;
    for(let n=0;n<2;n++) expect(await hostImage(source,"thumbnail",signal).catch(imageFailure)).toBe("too_large");
    expect(await hostImage(source,"original",signal).catch(imageFailure)).toBe("too_large");
    expect(await hostImage(source,"original",signal).catch(imageFailure)).toBe("not_shared");
  });
  it("prioritizes a requested original ahead of pending history thumbnails", async()=>{
    const calls:string[]=[];
    const resolve: (()=>void)[]=[];
    const fetcher=vi.fn().mockImplementation((url:string)=>{
      calls.push(url);
      return new Promise< Response >(r=>resolve.push(()=>r(response())));
    });
    vi.stubGlobal("fetch",fetcher);
    const a=acquireImage(source), b=acquireImage({...source,path:"b.png",identity:"b.png"});
    const history=acquireImage({...source,path:"history.png",identity:"history.png"});
    const full=acquireImage(source,false,"original");
    expect(calls.length).toBe(2);
    resolve[0]!();await a.ready;
    expect(calls[2]).toContain("variant=original");
    resolve[2]!();await full.ready;
    expect(calls[3]).toContain("history.png");
    resolve[1]!();resolve[3]!();
    await b.ready;await history.ready;
    [a,b,history,full].forEach(h=>h.release());
  });
  it("cancels queued and in-flight reads, including explicit originals",async()=>{
    const requests:AbortSignal[]=[];
    const fetcher=vi.fn().mockImplementation((_url,opts:RequestInit)=>{
      const signal=opts.signal!;requests.push(signal);
      return new Promise((_resolve,reject)=>signal.addEventListener("abort",()=>reject(Error("Cancelled")),{once:true}));
    });
    vi.stubGlobal("fetch",fetcher);
    const a=acquireImage(source),b=acquireImage(source,false,"original");
    const c=acquireImage({...source,path:"other.png",identity:"other.png"});
    const results=[a,b,c].map(h=>h.ready.catch(imageFailure));
    expect(requests.length).toBe(2);
    c.release();b.release();invalidateHostImages();
    expect(requests.every(s=>s.aborted)).toBe(true);
    expect(await Promise.all(results)).toEqual(["read_failed","read_failed","read_failed"]);
    expect(fetcher).toHaveBeenCalledTimes(2);a.release();
  });
});
