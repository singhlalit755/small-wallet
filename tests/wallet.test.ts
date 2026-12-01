import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { WalletError, WalletStore } from "../src/lib/wallet";

function withWallet(run: (wallet: WalletStore) => void) {
  const directory = mkdtempSync(join(tmpdir(), "wallet-test-"));
  const wallet = new WalletStore(join(directory, "test.db"));
  try {
    run(wallet);
  } finally {
    wallet.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

test("transfers funds between accounts", () => {
  withWallet((wallet) => {
    const from = wallet.createAccount();
    const to = wallet.createAccount();
    wallet.deposit(from.id, 2500);
    const result = wallet.transfer(from.id, to.id, 900);

    assert.equal(result.replayed, false);
    assert.equal(result.value.from.balancePaise, 1600);
    assert.equal(result.value.to.balancePaise, 900);
    assert.equal(result.value.from.balancePaise + result.value.to.balancePaise, 2500);
    assert.equal(wallet.getBalance(from.id).balancePaise, 1600);
    assert.equal(wallet.getBalance(to.id).balancePaise, 900);
  });
});

test("refuses a transfer that would overdraw the source", () => {
  withWallet((wallet) => {
    const from = wallet.createAccount();
    const to = wallet.createAccount();
    wallet.deposit(from.id, 100);

    assert.throws(
      () => wallet.transfer(from.id, to.id, 101),
      (error) => error instanceof WalletError && error.status === 409 && error.code === "insufficient_funds",
    );
    assert.equal(wallet.getBalance(from.id).balancePaise, 100);
    assert.equal(wallet.getBalance(to.id).balancePaise, 0);
  });
});

test("does not move money when the other account is missing or is the source", () => {
  withWallet((wallet) => {
    const account = wallet.createAccount();
    wallet.deposit(account.id, 400);

    assert.throws(
      () => wallet.transfer(account.id, account.id, 100),
      (error) => error instanceof WalletError && error.status === 400 && error.code === "invalid_request",
    );
    assert.throws(
      () => wallet.transfer(account.id, "missing-account", 100),
      (error) => error instanceof WalletError && error.status === 404 && error.code === "account_not_found",
    );
    assert.equal(wallet.getBalance(account.id).balancePaise, 400);
  });
});

test("rejects an amount that is not a positive integer paise", () => {
  withWallet((wallet) => {
    const account = wallet.createAccount();
    assert.throws(
      () => wallet.deposit(account.id, 1.5),
      (error) => error instanceof WalletError && error.status === 400 && error.code === "invalid_amount",
    );
    assert.equal(wallet.getBalance(account.id).balancePaise, 0);
  });
});

test("replaying an idempotency key has the effect of one transfer", () => {
  withWallet((wallet) => {
    const from = wallet.createAccount();
    const to = wallet.createAccount();
    wallet.deposit(from.id, 500);

    const first = wallet.transfer(from.id, to.id, 200, "transfer-1");
    const second = wallet.transfer(from.id, to.id, 200, "transfer-1");
    assert.equal(second.replayed, true);
    assert.deepEqual(second.value, first.value);
    assert.equal(wallet.getBalance(from.id).balancePaise, 300);
    assert.equal(wallet.getBalance(to.id).balancePaise, 200);

    assert.throws(
      () => wallet.transfer(from.id, to.id, 201, "transfer-1"),
      (error) => error instanceof WalletError && error.status === 409 && error.code === "idempotency_conflict",
    );
    assert.equal(wallet.getBalance(from.id).balancePaise, 300);
    assert.equal(wallet.getBalance(to.id).balancePaise, 200);
  });
});

test("a refused transfer stays refused when the same key is retried", () => {
  withWallet((wallet) => {
    const from = wallet.createAccount();
    const to = wallet.createAccount();
    wallet.deposit(from.id, 100);

    assert.throws(
      () => wallet.transfer(from.id, to.id, 250, "nope"),
      (error) => error instanceof WalletError && error.code === "insufficient_funds" && error.replayed === false,
    );
    wallet.deposit(from.id, 1_000);
    assert.throws(
      () => wallet.transfer(from.id, to.id, 250, "nope"),
      (error) => error instanceof WalletError && error.code === "insufficient_funds" && error.replayed === true,
    );
    assert.equal(wallet.getBalance(from.id).balancePaise, 1_100);
    assert.equal(wallet.getBalance(to.id).balancePaise, 0);
  });
});

test("keeps balances after the process that wrote them exits", () => {
  const directory = mkdtempSync(join(tmpdir(), "wallet-restart-"));
  const databasePath = join(directory, "wallet.db");
  const setup = spawnSync(
    process.execPath,
    ["--import", "tsx", join(import.meta.dirname, "persist-setup.ts"), databasePath],
    { encoding: "utf8", cwd: join(import.meta.dirname, "..") },
  );

  assert.equal(setup.status, 0, setup.stderr);
  const ids = JSON.parse(setup.stdout) as { from: string; to: string };
  const wallet = new WalletStore(databasePath);
  try {
    assert.equal(wallet.getBalance(ids.from).balancePaise, 1600);
    assert.equal(wallet.getBalance(ids.to).balancePaise, 900);
    const replay = wallet.transfer(ids.from, ids.to, 900, "restart-key");
    assert.equal(replay.replayed, true);
    assert.equal(wallet.getBalance(ids.from).balancePaise, 1600);
    assert.equal(wallet.getBalance(ids.to).balancePaise, 900);
  } finally {
    wallet.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

type WorkerResult = {
  succeeded: number;
  refused: number;
  conflicts: number;
  unexpected: string[];
};

function startTransfers(input: {
  databasePath: string;
  fromAccountId: string;
  toAccountId: string;
  amountPaise: number;
  attempts: number;
  idempotencyKey?: string;
  start: Int32Array;
}) {
  let markReady = () => {};
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  const done = new Promise<WorkerResult>((resolve, reject) => {
    const worker = new Worker(new URL("./transfer-worker.ts", import.meta.url), {
      execArgv: ["--import", "tsx"],
      workerData: input,
    });
    worker.on("message", (message: { type: string } & WorkerResult) => {
      if (message.type === "ready") markReady();
      else resolve(message);
    });
    worker.once("error", (error) => {
      markReady();
      reject(error);
    });
  });
  return { ready, done };
}

async function releaseTogether(
  start: Int32Array,
  workers: Array<ReturnType<typeof startTransfers>>,
) {
  await Promise.all(workers.map((worker) => worker.ready));
  Atomics.store(start, 0, 1);
  Atomics.notify(start, 0);
  return Promise.all(workers.map((worker) => worker.done));
}

test("concurrent transfers do not create or destroy money", { timeout: 30_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "wallet-concurrent-"));
  const databasePath = join(directory, "wallet.db");
  const wallet = new WalletStore(databasePath);
  const from = wallet.createAccount();
  const to = wallet.createAccount();
  const initial = 3_000;
  wallet.deposit(from.id, initial);
  wallet.deposit(to.id, initial);

  const start = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const attempts = 30;
  const amountPaise = 100;
  try {
    const [left, right] = await releaseTogether(start, [
      startTransfers({
        databasePath,
        fromAccountId: from.id,
        toAccountId: to.id,
        amountPaise,
        attempts,
        start,
      }),
      startTransfers({
        databasePath,
        fromAccountId: to.id,
        toAccountId: from.id,
        amountPaise,
        attempts,
        start,
      }),
    ]);

    assert.deepEqual(left.unexpected, []);
    assert.deepEqual(right.unexpected, []);
    assert.equal(left.succeeded + left.refused, attempts);
    assert.equal(right.succeeded + right.refused, attempts);

    const fromBalance = wallet.getBalance(from.id).balancePaise;
    const toBalance = wallet.getBalance(to.id).balancePaise;
    assert.equal(fromBalance + toBalance, initial * 2);
    assert.equal(fromBalance, initial - left.succeeded * amountPaise + right.succeeded * amountPaise);
    assert.equal(toBalance, initial - right.succeeded * amountPaise + left.succeeded * amountPaise);
    assert.ok(fromBalance >= 0);
    assert.ok(toBalance >= 0);
  } finally {
    wallet.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the same idempotency key applied concurrently moves money once", { timeout: 30_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "wallet-idempotent-race-"));
  const databasePath = join(directory, "wallet.db");
  const wallet = new WalletStore(databasePath);
  const from = wallet.createAccount();
  const to = wallet.createAccount();
  wallet.deposit(from.id, 100);

  const start = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const input = {
    databasePath,
    fromAccountId: from.id,
    toAccountId: to.id,
    amountPaise: 100,
    attempts: 1,
    idempotencyKey: "same-payment",
    start,
  };
  try {
    const [first, second] = await releaseTogether(start, [startTransfers(input), startTransfers(input)]);

    assert.deepEqual(first.unexpected, []);
    assert.deepEqual(second.unexpected, []);
    assert.equal(first.succeeded + second.succeeded, 2);
    assert.equal(first.refused + second.refused + first.conflicts + second.conflicts, 0);
    assert.equal(wallet.getBalance(from.id).balancePaise, 0);
    assert.equal(wallet.getBalance(to.id).balancePaise, 100);
  } finally {
    wallet.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
