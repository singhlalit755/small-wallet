import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const BUSY_TIMEOUT_MS = 5_000;
const MAX_IDEMPOTENCY_KEY_LENGTH = 200;

export class WalletError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code: string,
    public readonly replayed = false,
  ) {
    super(message);
    this.name = "WalletError";
  }
}

type Balance = { accountId: string; balancePaise: number };
type TransferReceipt = { from: Balance; to: Balance };
type Applied<T> = { value: T; replayed: boolean };
type StoredBody = { code: string; message: string };
type Claim<T> =
  | { kind: "value"; value: T; replayed: boolean }
  | { kind: "error"; error: WalletError };

class Retry extends Error {
  constructor() {
    super("retry");
    this.name = "Retry";
  }
}

export class WalletStore {
  private readonly db: DatabaseSync;

  constructor(databasePath: string) {
    this.db = new DatabaseSync(databasePath, { timeout: BUSY_TIMEOUT_MS });
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        balance_paise INTEGER NOT NULL DEFAULT 0 CHECK (balance_paise >= 0)
      );
      CREATE TABLE IF NOT EXISTS idempotency_keys (
        key TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        status INTEGER NOT NULL DEFAULT 200,
        response_json TEXT NOT NULL
      );
    `);
    this.ensureIdempotencyStatusColumn();
  }

  createAccount() {
    const account = { id: randomUUID(), balancePaise: 0 };
    this.db.prepare("INSERT INTO accounts (id, balance_paise) VALUES (?, 0)").run(account.id);
    return account;
  }

  getBalance(accountId: string): Balance {
    this.assertAccountId(accountId, "accountId");
    return this.readBalance(accountId);
  }

  deposit(accountId: string, amountPaise: number, key?: string): Applied<Balance> {
    this.assertAccountId(accountId, "accountId");
    this.assertAmount(amountPaise);
    return this.withIdempotency(key, JSON.stringify(["deposit", accountId, amountPaise]), () =>
      this.applyDeposit(accountId, amountPaise),
    );
  }

  transfer(
    fromAccountId: string,
    toAccountId: string,
    amountPaise: number,
    key?: string,
  ): Applied<TransferReceipt> {
    this.assertAccountId(fromAccountId, "fromAccountId");
    this.assertAccountId(toAccountId, "toAccountId");
    this.assertAmount(amountPaise);
    if (fromAccountId === toAccountId) {
      throw new WalletError(400, "Accounts must be different", "invalid_request");
    }
    return this.withIdempotency(
      key,
      JSON.stringify(["transfer", fromAccountId, toAccountId, amountPaise]),
      () => this.applyTransfer(fromAccountId, toAccountId, amountPaise),
    );
  }

  close() {
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // A checkpoint can fail while another connection still holds the file.
    }
    this.db.close();
  }

  private applyDeposit(accountId: string, amountPaise: number): Balance {
    const credited = this.credit(accountId, amountPaise);
    if (credited) return this.readBalance(accountId);
    const exists = this.db.prepare("SELECT id FROM accounts WHERE id = ?").get(accountId);
    if (!exists) throw new WalletError(404, "Account not found", "account_not_found");
    throw new WalletError(409, "Balance would exceed the maximum safe integer", "balance_overflow");
  }

  private applyTransfer(fromAccountId: string, toAccountId: string, amountPaise: number): TransferReceipt {
    const source = this.db.prepare("SELECT id FROM accounts WHERE id = ?").get(fromAccountId);
    const target = this.db.prepare("SELECT id FROM accounts WHERE id = ?").get(toAccountId);
    if (!source || !target) throw new WalletError(404, "Account not found", "account_not_found");

    const debited = this.db
      .prepare("UPDATE accounts SET balance_paise = balance_paise - ? WHERE id = ? AND balance_paise >= ?")
      .run(amountPaise, fromAccountId, amountPaise);
    if (Number(debited.changes) !== 1) throw new WalletError(409, "Insufficient funds", "insufficient_funds");
    if (!this.credit(toAccountId, amountPaise)) {
      throw new WalletError(409, "Balance would exceed the maximum safe integer", "balance_overflow");
    }
    return { from: this.readBalance(fromAccountId), to: this.readBalance(toAccountId) };
  }

  private credit(accountId: string, amountPaise: number) {
    const room = Number.MAX_SAFE_INTEGER - amountPaise;
    const credited = this.db
      .prepare("UPDATE accounts SET balance_paise = balance_paise + ? WHERE id = ? AND balance_paise <= ?")
      .run(amountPaise, accountId, room);
    return Number(credited.changes) === 1;
  }

  private readBalance(accountId: string): Balance {
    const row = this.db.prepare("SELECT balance_paise FROM accounts WHERE id = ?").get(accountId) as
      | { balance_paise: number | bigint }
      | undefined;
    if (!row) throw new WalletError(404, "Account not found", "account_not_found");
    const balancePaise = typeof row.balance_paise === "bigint" ? Number(row.balance_paise) : row.balance_paise;
    if (!Number.isSafeInteger(balancePaise)) {
      throw new WalletError(500, "Stored balance is not a safe integer", "internal_error");
    }
    return { accountId, balancePaise };
  }

  /**
   * BEGIN IMMEDIATE takes SQLite's write lock before any balance is read, so
   * concurrent transfers cannot both pass the funds check. The idempotency row
   * is committed in that same transaction: a retry either sees the saved
   * outcome or does not see a partial transfer.
   */
  private withIdempotency<T>(key: string | undefined, fingerprint: string, operation: () => T): Applied<T> {
    if (!key) return { value: this.transaction(operation), replayed: false };
    this.assertIdempotencyKey(key);

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const claim = this.transaction(() => this.claim(key, fingerprint, operation));
        if (claim.kind === "error") throw claim.error;
        return { value: claim.value, replayed: claim.replayed };
      } catch (error) {
        if (error instanceof Retry) continue;
        throw error;
      }
    }
    throw new WalletError(503, "Wallet is busy; retry the request", "busy");
  }

  private claim<T>(key: string, fingerprint: string, operation: () => T): Claim<T> {
    const previous = this.db
      .prepare("SELECT fingerprint, status, response_json FROM idempotency_keys WHERE key = ?")
      .get(key) as { fingerprint: string; status: number; response_json: string } | undefined;
    if (previous) return this.fromStored<T>(previous, fingerprint);

    this.db.exec("SAVEPOINT operation");
    try {
      const value = operation();
      this.db.exec("RELEASE operation");
      try {
        this.insertOutcome(key, fingerprint, 200, value);
      } catch (error) {
        if (isUniqueConstraint(error)) throw new Retry();
        throw error;
      }
      return { kind: "value", value, replayed: false };
    } catch (error) {
      if (error instanceof Retry) throw error;
      this.db.exec("ROLLBACK TO SAVEPOINT operation");
      this.db.exec("RELEASE operation");
      const normalized = normalizeSqliteError(error);
      if (normalized instanceof WalletError && normalized.status >= 400 && normalized.status < 500) {
        try {
          this.insertOutcome(key, fingerprint, normalized.status, {
            code: normalized.code,
            message: normalized.message,
          });
        } catch (insertError) {
          if (isUniqueConstraint(insertError)) throw new Retry();
          throw insertError;
        }
        return { kind: "error", error: normalized };
      }
      throw normalized;
    }
  }

  private fromStored<T>(
    previous: { fingerprint: string; status: number; response_json: string },
    fingerprint: string,
  ): Claim<T> {
    if (previous.fingerprint !== fingerprint) {
      throw new WalletError(409, "Idempotency key was used for a different request", "idempotency_conflict");
    }
    const body = JSON.parse(previous.response_json) as T & StoredBody;
    if (previous.status !== 200) {
      return {
        kind: "error",
        error: new WalletError(previous.status, body.message, body.code, true),
      };
    }
    return { kind: "value", value: body, replayed: true };
  }

  private insertOutcome(key: string, fingerprint: string, status: number, body: unknown) {
    this.db
      .prepare("INSERT INTO idempotency_keys (key, fingerprint, status, response_json) VALUES (?, ?, ?, ?)")
      .run(key, fingerprint, status, JSON.stringify(body));
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = operation();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // BEGIN never acquired a transaction, or SQLite already rolled it back.
      }
      throw normalizeSqliteError(error);
    }
  }

  private ensureIdempotencyStatusColumn() {
    const columns = this.db.prepare("PRAGMA table_info(idempotency_keys)").all() as Array<{ name: string }>;
    if (columns.length > 0 && !columns.some((column) => column.name === "status")) {
      this.db.exec("ALTER TABLE idempotency_keys ADD COLUMN status INTEGER NOT NULL DEFAULT 200");
    }
  }

  private assertAmount(amountPaise: number) {
    if (typeof amountPaise !== "number" || !Number.isSafeInteger(amountPaise) || amountPaise <= 0) {
      throw new WalletError(400, "amountPaise must be a positive safe integer", "invalid_amount");
    }
  }

  private assertAccountId(accountId: string, field: string) {
    if (typeof accountId !== "string" || accountId.trim() === "") {
      throw new WalletError(400, `${field} must be a non-empty string`, "invalid_request");
    }
  }

  private assertIdempotencyKey(key: string) {
    if (key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
      throw new WalletError(400, "Idempotency-Key must be at most 200 characters", "invalid_request");
    }
  }
}

function sqliteErrcode(error: unknown): number | undefined {
  if (typeof error === "object" && error !== null && "errcode" in error) {
    const errcode = (error as { errcode: unknown }).errcode;
    return typeof errcode === "number" ? errcode : undefined;
  }
  return undefined;
}

function isUniqueConstraint(error: unknown) {
  const errcode = sqliteErrcode(error);
  const message = error instanceof Error ? error.message : "";
  return errcode === 19 || /UNIQUE constraint failed/i.test(message);
}

function normalizeSqliteError(error: unknown): unknown {
  if (error instanceof WalletError || error instanceof Retry) return error;
  const errcode = sqliteErrcode(error);
  const primary = errcode === undefined ? undefined : errcode & 0xff;
  if (primary === 5 || primary === 6) {
    return new WalletError(503, "Wallet is busy; retry the request", "busy");
  }
  return error;
}

let singleton: WalletStore | undefined;

export function getWalletStore() {
  if (!singleton) singleton = new WalletStore(process.env.DATABASE_PATH ?? "./wallet.db");
  return singleton;
}

export function resetWalletStoreForTests(databasePath: string) {
  singleton?.close();
  singleton = new WalletStore(databasePath);
}

export function closeWalletStoreForTests() {
  singleton?.close();
  singleton = undefined;
}

export function errorResponse(error: unknown) {
  if (error instanceof WalletError) {
    const headers = new Headers();
    if (error.replayed) headers.set("Idempotency-Replayed", "true");
    return Response.json({ error: { code: error.code, message: error.message } }, { status: error.status, headers });
  }
  console.error(error);
  return Response.json({ error: { code: "internal_error", message: "Internal server error" } }, { status: 500 });
}
