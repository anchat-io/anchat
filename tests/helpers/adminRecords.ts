/**
 * The account's records as one device holds them, enough for the admin state:
 * `put` validates the body as the real one does, keeps it, and lays its projection through
 * the real `projectRecord` in the caller's transaction (what `AccountRecordSync.put` does);
 * `lay` is a record arriving from another device of the account.
 */
import {
  validateRecordBody,
  type RecordBody,
  type RecordKind,
} from "@/data/crypto/v2/accountRecord";
import {
  projectRecord,
  type RecordOrigin,
  type RecordProjectionDeps,
} from "@/infrastructure/records/recordProjections";

type AnyTx = Parameters<typeof projectRecord>[3];

export class AdminRecordsDouble {
  readonly puts: Array<{ kind: RecordKind; key: string; body: unknown }> = [];
  private readonly held = new Map<string, unknown>();
  private version = 0;
  constructor(private readonly selfUserId: string) {}

  of(kind: RecordKind, key?: string): Array<{ key: string; body: any }> {
    return this.puts.filter(p => p.kind === kind && (key === undefined || p.key === key));
  }

  async read(kind: RecordKind, key: string): Promise<RecordBody | null> {
    return (this.held.get(`${kind}:${key}`) as RecordBody | undefined) ?? null;
  }

  async put(kind: RecordKind, key: string, body: unknown, tx: AnyTx): Promise<void> {
    validateRecordBody(kind, body);
    const copy = JSON.parse(JSON.stringify(body));
    this.puts.push({ kind, key, body: copy });
    this.held.set(`${kind}:${key}`, copy);
    await this.project(kind, key, copy, tx, "local");
  }

  /** The record as another device sealed it, projected here. */
  async lay(kind: RecordKind, key: string, body: unknown, tx: AnyTx): Promise<void> {
    await this.project(kind, key, body, tx, "laid");
  }

  private async project(
    kind: RecordKind,
    key: string,
    body: unknown,
    tx: AnyTx,
    origin: RecordOrigin,
  ): Promise<void> {
    this.held.set(`${kind}:${key}`, body);
    this.version += 1;
    await projectRecord(
      {
        recordId: `${kind}:${key}`,
        kind,
        key,
        version: this.version,
        setAt: this.version,
        body: body as never,
      },
      this.selfUserId,
      {} as RecordProjectionDeps,
      tx,
      origin,
    );
  }
}
