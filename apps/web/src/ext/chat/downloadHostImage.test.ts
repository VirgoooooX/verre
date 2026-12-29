import { afterEach, describe, expect, it, vi } from "vitest";
import { downloadHostImage, HOST_DOWNLOAD_BYTES } from "./downloadHostImage";
const {saveBrowserBlob, getDesktopChrome} = vi.hoisted(()=>({saveBrowserBlob:vi.fn(),getDesktopChrome:vi.fn(()=>({platform:"web",embeddedCore:false}))}));
vi.mock("~/api/session",()=>({getSession:()=>"test-session"}));
vi.mock("~/lib/desktopChrome",()=>({getDesktopChrome}));
vi.mock("~/lib/download",()=>({saveBrowserBlob,sanitizeFilename:(name:string)=>name}));
const source={kind:"host" as const,threadId:"codex:1",path:"wide.png",identity:"wide.png"};
const bytes=new Uint8Array([1,2,3,4]);
const response=(length=4)=>new Response(bytes,{headers:{"content-type":"application/octet-stream","content-length":String(length)}});
afterEach(()=>{vi.unstubAllGlobals();saveBrowserBlob.mockReset();getDesktopChrome.mockReturnValue({platform:"web",embeddedCore:false});});
describe("converted image original download",()=>{
  it("streams through a user-selected writable without creating a raw Blob",async()=>{
    const written: number[]=[];
    const write=vi.fn((part:Uint8Array)=>{written.push(...part);});
    const close=vi.fn();
    const picker=vi.fn().mockResolvedValue({createWritable:async()=>new WritableStream({write,close})});
    vi.stubGlobal("window",{showSaveFilePicker:picker});
    const fetcher=vi.fn().mockResolvedValue(response());
    vi.stubGlobal("fetch",fetcher);
    expect(await downloadHostImage(source,"wide.png","a".repeat(64),new AbortController().signal)).toBe(true);
    expect(picker).toHaveBeenCalledWith({suggestedName:"wide.png"});
    expect(fetcher.mock.calls[0]![0]).toContain("variant=download");
    expect(fetcher.mock.calls[0]![1].headers.authorization).toBe("Bearer test-session");
    expect(written).toEqual([...bytes]);expect(close).toHaveBeenCalled();expect(saveBrowserBlob).not.toHaveBeenCalled();
  });
  it("aborts an incomplete writable rather than saving partial source",async()=>{
    const abort=vi.fn(); const close=vi.fn();
    vi.stubGlobal("window",{showSaveFilePicker:async()=>({createWritable:async()=>new WritableStream({abort,close})})});
    vi.stubGlobal("fetch",vi.fn().mockResolvedValue(response(5)));
    await expect(downloadHostImage(source,"wide.png","a".repeat(64),new AbortController().signal)).rejects.toThrow();
    expect(abort).toHaveBeenCalled();expect(close).not.toHaveBeenCalled();
  });
  it("uses the bounded browser fallback and refuses a larger advertised file",async()=>{
    vi.stubGlobal("window",{});
    vi.stubGlobal("fetch",vi.fn().mockResolvedValueOnce(response()).mockResolvedValueOnce(response(HOST_DOWNLOAD_BYTES+1)));
    expect(await downloadHostImage(source,"wide.png","a".repeat(64),new AbortController().signal)).toBe(true);
    expect(await saveBrowserBlob.mock.calls[0]![1].arrayBuffer()).toEqual(bytes.buffer);
    await expect(downloadHostImage(source,"wide.png","a".repeat(64),new AbortController().signal)).rejects.toThrow();
    expect(saveBrowserBlob).toHaveBeenCalledTimes(1);
  });
  it("uses native desktop streaming, not browser download or raw IPC payload",async()=>{
    getDesktopChrome.mockReturnValue({platform:"windows",embeddedCore:true});
    const invoke=vi.fn().mockResolvedValue(true);
    vi.stubGlobal("window",{__TAURI_INTERNALS__:{invoke}});
    const fetcher=vi.fn();vi.stubGlobal("fetch",fetcher);
    expect(await downloadHostImage(source,"wide.png","a".repeat(64),new AbortController().signal)).toBe(true);
    expect(invoke).toHaveBeenCalledWith("save_original_image",{threadId:source.threadId,path:source.path,filename:"wide.png", expectedSha256:"a".repeat(64)});
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("uses browser delivery for Tauri windows configured with an external core",async()=>{
    getDesktopChrome.mockReturnValue({platform:"windows",embeddedCore:false});
    const invoke=vi.fn();
    vi.stubGlobal("window",{__TAURI_INTERNALS__:{invoke}});
    vi.stubGlobal("fetch",vi.fn().mockResolvedValue(response()));
    expect(await downloadHostImage(source,"wide.png","a".repeat(64),new AbortController().signal)).toBe(true);
    expect(invoke).not.toHaveBeenCalled();
    expect(await saveBrowserBlob.mock.calls[0]![1].arrayBuffer()).toEqual(bytes.buffer);
  });
  it("does not read the server when the user cancels the save picker",async()=>{
    vi.stubGlobal("window",{showSaveFilePicker:async()=>{throw new DOMException("Cancelled","AbortError");}});
    const fetcher=vi.fn();vi.stubGlobal("fetch",fetcher);
    expect(await downloadHostImage(source,"wide.png","a".repeat(64),new AbortController().signal)).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
