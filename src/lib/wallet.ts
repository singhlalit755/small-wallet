import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";

export class WalletError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type IdempotentRecord = { fingerprint: string; response: unknown };

export class WalletStore {
  private readonly db: DatabaseSync;

  constructor(databasePath: string) {
    this.db = new DatabaseSync(databasePath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        balance_paise INTEGER NOT NULL DEFAULT 0 CHECK (balance_paise >= 0)
      );
      CREATE TABLE IF NOT EXISTS idempotency_keys (
        key TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        response_json TEXT NOT NULL
      );
    `);
  }

  createAccount() {
    const account = { id: randomUUID(), balancePaise: 0 };
    this.db.prepare("INSERT INTO accounts (id) VALUES (?)").run(account.id);
    return account;
  }

  getBalance(accountId: string) {
    const row = this.db.prepare("SELECT balance_paise FROM accounts WHERE id = ?").get(accountId) as
      | { balance_paise: number }
      | undefined;
    if (!row) throw new WalletError(404, "Account not found");
    return { accountId, balancePaise: row.balance_paise };
  }

  deposit(accountId: string, amountPaise: number, key?: string) {
    this.validateAmount(amountPaise);
    return this.withIdempotency(key, `deposit:${accountId}:${amountPaise}`, () => {
      const result = this.db.prepare(
        "UPDATE accounts SET balance_paise = balance_paise + ? WHERE id = ?",
      ).run(amountPaise, accountId);
      if (Number(result.changes) === 0) throw new WalletError(404, "Account not found");
      return this.getBalance(accountId);
    });
  }

  transfer(fromAccountId: string, toAccountId: string, amountPaise: number, key?: string) {
    this.validateAmount(amountPaise);
    if (fromAccountId === toAccountId) throw new WalletError(400, "Accounts must be different");
    return this.withIdempotency(
      key,
      `transfer:${fromAccountId}:${toAccountId}:${amountPaise}`,
      () => {
          const source = this.db.prepare("SELECT id, balance_paise FROM accounts WHERE id = ?").get(fromAccountId) as
            | { id: string; balance_paise: number }
            | undefined;
          const target = this.db.prepare("SELECT id FROM accounts WHERE id = ?").get(toAccountId);
          if (!source || !target) throw new WalletError(404, "Account not found");
          if (source.balance_paise < amountPaise) throw new WalletError(409, "Insufficient funds");

          this.db.prepare("UPDATE accounts SET balance_paise = balance_paise - ? WHERE id = ?").run(amountPaise, fromAccountId);
          this.db.prepare("UPDATE accounts SET balance_paise = balance_paise + ? WHERE id = ?").run(amountPaise, toAccountId);
          const response = {
            from: this.getBalance(fromAccountId),
            to: this.getBalance(toAccountId),
          };
          return response;
      },
    );
  }

  close() {
    this.db.close();
  }

  private validateAmount(amountPaise: number) {
    if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) {
      throw new WalletError(400, "amountPaise must be a positive safe integer");
    }
  }

  private withIdempotency<T>(key: string | undefined, fingerprint: string, operation: () => T): T {
    if (!key) return this.inTransaction(operation);
    if (key.length > 200) throw new WalletError(400, "Idempotency-Key must be at most 200 characters");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const previous = this.db.prepare("SELECT fingerprint, response_json FROM idempotency_keys WHERE key = ?").get(key) as
        | { fingerprint: string; response_json: string }
        | undefined;
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new WalletError(409, "Idempotency key was used for a different request");
        const response = JSON.parse(previous.response_json) as T;
        this.db.exec("COMMIT");
        return response;
      }
      const response = operation();
      this.db.prepare("INSERT INTO idempotency_keys (key, fingerprint, response_json) VALUES (?, ?, ?)")
        .run(key, fingerprint, JSON.stringify(response));
      this.db.exec("COMMIT");
      return response;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private inTransaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const response = operation();
      this.db.exec("COMMIT");
      return response;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

let singleton: WalletStore | undefined;
export function getWalletStore() {
  if (!singleton) singleton = new WalletStore(process.env.DATABASE_PATH ?? "./wallet.db");
  return singleton;
}

export function errorResponse(error: unknown) {
  if (error instanceof WalletError) {
    return Response.json({ error: error.message }, { status: error.status });
  }
  console.error(error);
  return Response.json({ error: "Internal server error" }, { status: 500 });
}
