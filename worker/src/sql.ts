/** Sous-ensemble de l'API SQLite des Durable Objects, pour que la logique reste testable hors Workers (node:sqlite). */
export interface SqlCursor<T> {
  toArray(): T[];
}

export interface Sql {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursor<T>;
  /** Exécute plusieurs instructions dans une transaction (facultatif : les tests s'en passent ou l'émulent). */
  transactionSync?<T>(fn: () => T): T;
}
