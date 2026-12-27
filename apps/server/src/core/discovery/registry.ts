import type { DB } from "../db.js";
import type { DiscoveryCoordinator } from "./coordinator.js";

const byDb = new WeakMap<DB, DiscoveryCoordinator>();

export function setDiscoveryCoordinator(db: DB, coordinator: DiscoveryCoordinator | null): void {
  if (coordinator) byDb.set(db, coordinator);
  else byDb.delete(db);
}

export function getDiscoveryCoordinator(db: DB): DiscoveryCoordinator | null {
  return byDb.get(db) ?? null;
}
