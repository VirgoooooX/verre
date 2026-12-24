import { useId, useState } from "react";
import type { ArtifactImageGrant } from "~/api/protocol";
import { useT } from "~/i18n";
import { canPickSystemFolder, pickSystemFolder } from "~/lib/desktopChrome";
import { errorMessage, toast } from "~/state/toast";
import { useIsLocalDesktop } from "~/state/store";
import { Button } from "~/components/ui/button";
import { Dialog, DialogDescription, DialogPopup, DialogTitle } from "~/components/ui/overlay";
import { changeArtifactGrant, useArtifactGrants } from "./artifactAccess";

export function ArtifactGrantControl({ candidate }: { candidate: ArtifactImageGrant & {path: string} }) {
  const local = useIsLocalDesktop();
  const t = useT();
  const inputId = useId();
  const [open, setOpen] = useState(false);
  const [directory, setDirectory] = useState(candidate.directory);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const comparison = (value: string) => {
    const normalized = value.replaceAll("\\", "/").replace(/\/+$/, "");
    return /^[a-z]:/i.test(normalized) ? normalized.toLowerCase() : normalized;
  };
  const containsImage = comparison(candidate.path).startsWith(comparison(directory.trim()) + "/");
  if (!local) return <span className="ms-2">{t("artifactImages.hostOnly")}</span>;
  return <>
    <button type="button" className="ms-2 cursor-pointer text-foreground underline underline-offset-2"
      onClick={() => { setDirectory(candidate.directory); setError(null); setOpen(true); }}>{t("artifactImages.allow")}</button>
    <Dialog open={open} onOpenChange={value => { if (!busy) setOpen(value); }}>
      <DialogPopup className="max-w-md overflow-y-auto p-4">
        <DialogTitle>{t("artifactImages.allow")}</DialogTitle>
        <DialogDescription>{t("artifactImages.explain")}</DialogDescription>
        <div className="mt-3 space-y-2 text-sm">
          <div className="text-muted-foreground">{t("artifactImages.project")}</div>
          <div className="break-all font-mono text-xs">{candidate.project}</div>
          <label className="block text-muted-foreground" htmlFor={inputId}>{t("artifactImages.folder")}</label>
          <input id={inputId} data-artifact-directory="" className="w-full rounded-md border bg-background px-2 py-2 font-mono text-xs"
            value={directory} disabled={busy} onChange={e => setDirectory(e.target.value)} />
          {canPickSystemFolder() ? <Button size="sm" variant="outline" disabled={busy}
            onClick={() => void pickSystemFolder(directory).then(path => { if (path) setDirectory(path); })}>{t("storage.change")}</Button> : null}
          {error ? <p role="alert" className="break-words text-xs text-destructive-foreground">{error}</p> : null}
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="outline" disabled={busy} onClick={() => setOpen(false)}>{t("common.cancel")}</Button>
          <Button disabled={busy || !directory.trim() || !containsImage} onClick={() => {
            setBusy(true); setError(null);
            void changeArtifactGrant({ project: candidate.project, directory: directory.trim() }, true)
              .then(() => { setOpen(false); toast.success(t("artifactImages.allowed")); }, failure => setError(errorMessage(failure)))
              .finally(() => setBusy(false));
          }}>{t("artifactImages.allow")}</Button>
        </div>
      </DialogPopup>
    </Dialog>
  </>;
}

export function ArtifactGrantList() {
  const t = useT();
  const grants = useArtifactGrants();
  const local = useIsLocalDesktop();
  const [busy, setBusy] = useState<string | null>(null);
  if (!local) return null;
  return <div className="mt-5 space-y-2">
    <h3 className="text-sm font-medium">{t("artifactImages.title")}</h3>
    <p className="text-xs text-muted-foreground">{t("artifactImages.explain")}</p>
    {!grants.length ? <p className="text-xs text-muted-foreground">{t("artifactImages.none")}</p> : null}
    {grants.map(grant => {
      const key = JSON.stringify(grant);
      return <div key={key} className="flex items-start justify-between gap-2 rounded-md border px-3 py-2">
        <div className="min-w-0 break-all text-xs">
          <div className="font-medium">{grant.directory}</div>
          <div className="text-muted-foreground">{grant.project}</div>
        </div>
        <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => {
          setBusy(key);
          void changeArtifactGrant(grant, false).catch(error => toast.error(errorMessage(error))).finally(() => setBusy(null));
        }}>{t("artifactImages.revoke")}</Button>
      </div>;
    })}
  </div>;
}
