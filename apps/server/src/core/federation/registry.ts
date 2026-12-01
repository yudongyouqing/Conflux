import type { DB } from "../db.js";
import type { FederationAggregator } from "./aggregator.js";

// Keyed per-DB so isolated test servers never see each other's aggregators.
const byDb = new WeakMap<DB, FederationAggregator>();

export function setFederationAggregator(db: DB, aggregator: FederationAggregator | null): void {
  if (aggregator) byDb.set(db, aggregator);
  else byDb.delete(db);
}

export function getFederationAggregator(db: DB): FederationAggregator | null {
  return byDb.get(db) ?? null;
}
