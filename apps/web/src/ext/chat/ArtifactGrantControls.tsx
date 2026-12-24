import { useState } from "react";
import { useT } from "~/i18n";
import { errorMessage, toast } from "~/state/toast";
import { useIsLocalDesktop } from "~/state/store";
import { Button } from "~/components/ui/button";
import { revokeArtifactGrant, useArtifactGrants } from "./artifactAccess";

export function ArtifactGrantList() {
  const t = useT();
  const grants = useArtifactGrants();
  const local = useIsLocalDesktop();
  const [busy, setBusy] = useState<string | null>(null);
  if (!local || !grants.length) return null;
  return <div className="mt-5 space-y-2">
    <h3 className="text-sm font-medium">{t("artifactImages.title")}</h3>
    <p className="text-xs text-muted-foreground">{t("artifactImages.explain")}</p>
    {grants.map(grant => {
      const key = JSON.stringify(grant);
      return <div key={key} className="flex items-start justify-between gap-2 rounded-md border px-3 py-2">
        <div className="min-w-0 break-all text-xs">
          <div className="font-medium">{grant.directory}</div>
          <div className="text-muted-foreground">{grant.project}</div>
        </div>
        <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => {
          setBusy(key);
          void revokeArtifactGrant(grant).catch(error => toast.error(errorMessage(error))).finally(() => setBusy(null));
        }}>{t("artifactImages.revoke")}</Button>
      </div>;
    })}
  </div>;
}
