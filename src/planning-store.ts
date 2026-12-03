import { DatabaseSync } from "node:sqlite";

export type RunRecord = {
  run_id: string;
  repository: string;
  issue_number: number;
  issue_url: string;
  created_at: string;
};

export type PlanningRecordKind =
  "issue" | "context" | "round" | "answer" | "sip" | "implementation" | "base";

/**
 * Append-only planning records beside the event journal: the issue snapshot,
 * discovered context, planner rounds, human answers and SIP artifacts.
 * Workflow state and approvals stay in the journal; nothing here grants
 * approval. (run, kind, key) is unique, so a repeated write of the same fact
 * is detected instead of duplicated.
 */
export class PlanningStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(
      `PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS planning_runs (
        run_id TEXT PRIMARY KEY,
        repository TEXT NOT NULL,
        issue_number INTEGER NOT NULL,
        issue_url TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS planning_records (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES planning_runs(run_id),
        kind TEXT NOT NULL,
        record_key TEXT NOT NULL,
        record_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(run_id, kind, record_key)
      );

      -- Mutable coordination state (not a record of facts): who is planning.
      CREATE TABLE IF NOT EXISTS planning_leases (
        run_id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        pid INTEGER NOT NULL,
        acquired_at TEXT NOT NULL
      );

      CREATE TRIGGER IF NOT EXISTS planning_runs_no_update
        BEFORE UPDATE ON planning_runs
        BEGIN SELECT RAISE(ABORT, 'append only'); END;
      CREATE TRIGGER IF NOT EXISTS planning_runs_no_delete
        BEFORE DELETE ON planning_runs
        BEGIN SELECT RAISE(ABORT, 'append only'); END;
      CREATE TRIGGER IF NOT EXISTS planning_records_no_update
        BEFORE UPDATE ON planning_records
        BEGIN SELECT RAISE(ABORT, 'append only'); END;
      CREATE TRIGGER IF NOT EXISTS planning_records_no_delete
        BEFORE DELETE ON planning_records
        BEGIN SELECT RAISE(ABORT, 'append only'); END;`,
    );
  }

  createRun(run: RunRecord): void {
    this.db
      .prepare(
        "INSERT INTO planning_runs(run_id, repository, issue_number, issue_url, created_at) VALUES (?,?,?,?,?)",
      )
      .run(
        run.run_id,
        run.repository,
        run.issue_number,
        run.issue_url,
        run.created_at,
      );
  }

  /**
   * Create a run together with its planned base commit (SIP-005 K1), in one
   * IMMEDIATE transaction, so no run can exist without its base record.
   */
  createRunWithBase(run: RunRecord, baseSha: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.createRun(run);
      this.put(run.run_id, "base", "planned", baseSha);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getRun(runId: string): RunRecord | undefined {
    const row = this.db
      .prepare(
        "SELECT run_id, repository, issue_number, issue_url, created_at FROM planning_runs WHERE run_id=?",
      )
      .get(runId) as RunRecord | undefined;
    return row ? { ...row } : undefined;
  }

  /**
   * Insert a record once. Returns false when an identical record already
   * exists; throws when a different record already occupies the key.
   */
  put(
    runId: string,
    kind: PlanningRecordKind,
    key: string,
    value: unknown,
  ): boolean {
    const json = JSON.stringify(value);
    const existing = this.get(runId, kind, key);
    if (existing !== undefined) {
      if (JSON.stringify(existing) === json) return false;
      throw new Error(
        `Planning record ${kind}/${key} already recorded with different content`,
      );
    }
    this.db
      .prepare(
        "INSERT INTO planning_records(run_id, kind, record_key, record_json, created_at) VALUES (?,?,?,?,?)",
      )
      .run(runId, kind, key, json, new Date().toISOString());
    return true;
  }

  get(runId: string, kind: PlanningRecordKind, key: string): unknown {
    const row = this.db
      .prepare(
        "SELECT record_json FROM planning_records WHERE run_id=? AND kind=? AND record_key=?",
      )
      .get(runId, kind, key) as { record_json: string } | undefined;
    return row ? (JSON.parse(row.record_json) as unknown) : undefined;
  }

  list(
    runId: string,
    kind: PlanningRecordKind,
  ): { key: string; value: unknown }[] {
    return (
      this.db
        .prepare(
          "SELECT record_key, record_json FROM planning_records WHERE run_id=? AND kind=? ORDER BY sequence",
        )
        .all(runId, kind) as { record_key: string; record_json: string }[]
    ).map((row) => ({
      key: row.record_key,
      value: JSON.parse(row.record_json) as unknown,
    }));
  }

  /**
   * Claim the planning lease for a run inside one IMMEDIATE transaction, so
   * at most one process can take over a stale lease. Returns false when a
   * live process holds it. `isAlive` decides whether a recorded PID is live.
   */
  acquireLease(
    runId: string,
    owner: string,
    pid: number,
    isAlive: (pid: number) => boolean,
  ): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.db
        .prepare("SELECT owner, pid FROM planning_leases WHERE run_id=?")
        .get(runId) as { owner: string; pid: number } | undefined;
      if (current && current.owner !== owner && isAlive(current.pid)) {
        this.db.exec("ROLLBACK");
        return false;
      }
      this.db
        .prepare(
          "INSERT OR REPLACE INTO planning_leases(run_id, owner, pid, acquired_at) VALUES (?,?,?,?)",
        )
        .run(runId, owner, pid, new Date().toISOString());
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Release only the lease this owner holds; never another process's lease. */
  releaseLease(runId: string, owner: string): void {
    this.db
      .prepare("DELETE FROM planning_leases WHERE run_id=? AND owner=?")
      .run(runId, owner);
  }

  close(): void {
    this.db.close();
  }
}
