import { useSyncExternalStore } from "react";
import { invalidateHostImages } from "./inlineImageResource";
import { client } from "~/api/client";
import type { ArtifactImageGrant } from "~/api/protocol";

const empty: ArtifactImageGrant[] = [];
let grants = empty;
let revision = 0;
const subscribers = new Set<() => void>();
const subscribe = (f: () => void) => { subscribers.add(f); return () => { subscribers.delete(f); }; };
export const useArtifactGrants = () => useSyncExternalStore(subscribe, () => grants, () => empty);
function install(next: ArtifactImageGrant[]) {
  if (JSON.stringify(grants) === JSON.stringify(next)) return;
  grants = next;
  invalidateHostImages();
  subscribers.forEach(f => f());
}
export function clearArtifactGrants() { ++revision; if (!grants.length) invalidateHostImages(); else install(empty); }
export async function refreshArtifactGrants() {
  const ticket = ++revision;
  try {
    const next = await client().request("artifactImages.list", {});
    if (ticket === revision && Array.isArray(next)) install(next);
  } catch {
    // Older hosts and disconnected clients cannot authorize external automatic reads.
    if (ticket === revision) install(empty);
  }
}
export async function revokeArtifactGrant(grant: ArtifactImageGrant) {
  const next = await client().request("artifactImages.revoke", grant);
  ++revision;
  install(next);
}
