import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { CheckIcon, CopyIcon, DownloadIcon, XIcon, ZoomInIcon, ZoomOutIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useT } from "~/i18n";
import { acquireImage, imageFailure, imageFailureKey, useHostImageEpoch } from "~/ext/chat/inlineImageResource";
import type { ImagePreviewFailure } from "~/api/protocol";
import { downloadHostImage } from "~/ext/chat/downloadHostImage";
import { saveBlob } from "~/lib/download";
import { useImageViewport } from "~/ext/chat/useImageViewport";
import { actions, useStore } from "~/state/store";
import { errorMessage, toast } from "~/state/toast";
import { Button } from "./ui/button";
import { Tip } from "./ui/overlay";

async function imageToPngBlob(src: string): Promise<Blob> {
  const response = await fetch(src);
  const raw = await response.blob();
  if (raw.type === "image/png") return raw;
  const bitmap = await createImageBitmap(raw);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas unavailable");
    ctx.drawImage(bitmap, 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("Encode failed"))), "image/png");
    });
  } finally {
    bitmap.close();
  }
}

const IMAGE_MIME_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
};

function imageExtension(mime: string) {
  const normalized = mime.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return IMAGE_MIME_EXT[normalized] ?? "png";
}

export function ImageLightbox() {
  const t = useT();
  const storedImage = useStore((s) => s.lightbox);
  const hostEpoch = useHostImageEpoch();
  const stale = storedImage?.hostImageEpoch !== undefined && storedImage.hostImageEpoch !== hostEpoch;
  const lightbox = stale ? null : storedImage;
  useEffect(() => { if (stale) actions.closeLightbox(); }, [stale, hostEpoch]);
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);
  const activeDownload = useRef<AbortController | null>(null);
  useEffect(() => {
    setSaving(false);
    return () => { activeDownload.current?.abort(); activeDownload.current = null; };
  }, [lightbox]);
  const [retry, setRetry] = useState(0);
  const [original, setOriginal] = useState<{image: typeof lightbox; src?: string; converted?: boolean; sourceSha256?: string; failure?: ImagePreviewFailure} | null>(null);
  useEffect(() => {
    if (!lightbox?.originalSource) return;
    let alive = true;
    const handle = acquireImage(lightbox.originalSource, retry > 0, "original");
    setOriginal(null);
    void handle.ready.then(value => {
      if (alive) setOriginal({image: lightbox, src: value.url, converted: value.converted, sourceSha256: value.sourceSha256});
    }, error => {
      if (alive) setOriginal({image: lightbox, failure: imageFailure(error)});
    });
    return () => { alive = false; handle.release(); };
  }, [lightbox, retry]);
  const originalResult = original?.image === lightbox ? original : null;
  const src = lightbox?.originalSource ? originalResult?.src : lightbox?.src;
  const displaySrc = src || lightbox?.src;
  const originalFailure = originalResult?.failure;
  const view = useImageViewport(lightbox, !!src);
  const zoomed = view.pose.scale > 1;

  useEffect(() => {
    setCopied(false);
  }, [src]);

  const copyImage = async () => {
    if (!lightbox || !src) return;
    if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
      toast.info(t("image.copyUnsupported"));
      return;
    }
    try {
      const png = await imageToPngBlob(src);
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      toast.error(t("image.copyFailed"));
    }
  };

  const downloadImage = async () => {
    if (!lightbox || !src || activeDownload.current) return;
    const abort = new AbortController();
    activeDownload.current = abort;
    setSaving(true);
    try {
      if (originalResult?.converted && lightbox.originalSource) {
        await downloadHostImage(lightbox.originalSource, lightbox.filename || "image.png", originalResult.sourceSha256!, abort.signal);
        return;
      }
      const response = await fetch(src,{signal:abort.signal});
      if (!response.ok) throw new Error("HTTP " + response.status);
      const blob = await response.blob();
      if (!blob.type.startsWith("image/")) throw new Error("Not an image");
      const ext = imageExtension(blob.type);
      const name = lightbox.filename || "image";
      await saveBlob(/\.(png|jpe?g|webp|gif|avif|bmp|ico|svg)$/i.test(name) ? name : `${name}.${ext}`, blob);
    } catch (error) {
      if (!abort.signal.aborted) toast.error(errorMessage(error));
    } finally {
      if (activeDownload.current === abort) {
        activeDownload.current = null;
        setSaving(false);
      }
    }
  };

  return (
    <DialogPrimitive.Root open={!!lightbox} onOpenChange={(open) => !open && actions.closeLightbox()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop className="fixed inset-0 z-[100] bg-black/80 backdrop-blur-xs transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0" />
        <DialogPrimitive.Popup className="fixed inset-0 z-[101] flex flex-col outline-none transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0">
          <DialogPrimitive.Title className="sr-only">{lightbox?.alt || t("item.image")}</DialogPrimitive.Title>
          <div className="pointer-events-none fixed top-[max(0.75rem,env(safe-area-inset-top))] right-3 z-10 flex items-center gap-1">
            <div className="pointer-events-auto flex items-center gap-0.5 rounded-xl border border-white/15 bg-black/70 p-1 text-white shadow-lg backdrop-blur-md">
              <Tip label={zoomed ? t("image.fit") : t(view.zoomInLabel)}>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  className="text-white/85 hover:bg-white/15 hover:text-white"
                  aria-label={zoomed ? t("image.fit") : t(view.zoomInLabel)}
                  disabled={!src}
                  onClick={() => view.toggle()}
                >
                  {zoomed ? <ZoomOutIcon /> : <ZoomInIcon />}
                </Button>
              </Tip>
              <Tip label={copied ? t("common.copied") : t("image.copy")}>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  className="text-white/85 hover:bg-white/15 hover:text-white"
                  aria-label={t("image.copy")}
                  disabled={!src}
                  onClick={() => void copyImage()}
                >
                  {copied ? <CheckIcon /> : <CopyIcon />}
                </Button>
              </Tip>
              <Tip label={t("image.download")}>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  className="text-white/85 hover:bg-white/15 hover:text-white"
                  aria-label={t("image.download")}
                  disabled={!src || saving}
                  onClick={() => void downloadImage()}
                >
                  <DownloadIcon />
                </Button>
              </Tip>
              <Tip label={t("common.close")}>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  className="text-white/85 hover:bg-white/15 hover:text-white"
                  aria-label={t("common.close")}
                  onClick={actions.closeLightbox}
                >
                  <XIcon />
                </Button>
              </Tip>
            </div>
          </div>
          <div
            ref={view.ref}
            data-image-viewport
            data-image-scale={view.pose.scale}
            data-image-x={view.pose.x}
            data-image-y={view.pose.y}
            className="relative min-h-0 flex-1 overflow-hidden touch-none select-none"
            onPointerDown={view.onPointerDown}
            onPointerMove={view.onPointerMove}
            onPointerUp={event => view.finish(event, actions.closeLightbox)}
            onPointerCancel={event => view.finish(event, actions.closeLightbox, true)}
            onLostPointerCapture={event => { if (event.target === event.currentTarget) view.finish(event, actions.closeLightbox, true); }}
          >
            {displaySrc && lightbox ? (
              <img
                src={displaySrc}
                alt={lightbox.alt || t("item.image")}
                draggable={false}
                onLoad={view.loaded}
                className={"absolute left-1/2 top-1/2 max-w-none rounded-lg bg-background/5 shadow-2xl select-none " + (zoomed ? "cursor-grab active:cursor-grabbing" : "cursor-zoom-in")}
                style={{width:view.fitted.width || undefined,height:view.fitted.height || undefined,
                  visibility:view.fitted.width ? "visible" : "hidden",
                  transform:"translate(-50%, -50%) translate("+view.pose.x+"px, "+view.pose.y+"px) scale("+view.pose.scale+")"}}
              />
            ) : null}
          </div>
          {src && originalResult?.converted && <div role="status" className="pointer-events-none fixed bottom-[max(1rem,env(safe-area-inset-bottom))] inset-x-4 mx-auto w-fit max-w-[calc(100%-2rem)] rounded-lg bg-black/85 p-3 text-xs text-white">{t("inlineImage.displayConverted")}</div>}
          {lightbox?.originalSource && !src && <div role="status" className="pointer-events-auto fixed bottom-[max(1rem,env(safe-area-inset-bottom))] inset-x-4 mx-auto w-fit max-w-[calc(100%-2rem)] rounded-lg bg-black/85 p-3 text-sm text-white">
            {originalFailure ? <>{t(imageFailureKey(originalFailure))} <button type="button" className="underline" onClick={() => setRetry(n => n + 1)}>{t("common.retry")}</button></> : t("common.loading")}
          </div>}
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
