import type { DB } from "../db.js";
import type { DiscoveryCoordinator } from "./coordinator.js";

// Keyed per-DB so multiple isolated servers (tests, federation) never see
// each other's discovery state. Type-only import keeps this module cycle-free.
const byDb = new WeakMap<DB, DiscoveryCoordinator>();

export function setDiscoveryCoordinator(db: DB, coordinator: DiscoveryCoordinator | null): void {
  if (coordinator) byDb.set(db, coordinator);
  else byDb.delete(db);
}

export function getDiscoveryCoordinator(db: DB): DiscoveryCoordinator | null {
  return byDb.get(db) ?? null;
}
