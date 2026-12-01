import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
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
    assert.equal(result.from.balancePaise, 1600);
    assert.equal(result.to.balancePaise, 900);
  });
});

test("refuses a transfer that would overdraw the source", () => {
  withWallet((wallet) => {
    const from = wallet.createAccount();
    const to = wallet.createAccount();
    wallet.deposit(from.id, 100);
    assert.throws(() => wallet.transfer(from.id, to.id, 101), (error) =>
      error instanceof WalletError && error.status === 409,
    );
    assert.equal(wallet.getBalance(from.id).balancePaise, 100);
    assert.equal(wallet.getBalance(to.id).balancePaise, 0);
  });
});

test("replays idempotent transfers and keeps concurrent transfers balanced", async () => {
  withWallet((wallet) => {
    const from = wallet.createAccount();
    const to = wallet.createAccount();
    wallet.deposit(from.id, 500);
    const first = wallet.transfer(from.id, to.id, 50, "transfer-1");
    assert.deepEqual(wallet.transfer(from.id, to.id, 50, "transfer-1"), first);
    assert.throws(() => wallet.transfer(from.id, to.id, 51, "transfer-1"), WalletError);
  });

  const directory = mkdtempSync(join(tmpdir(), "wallet-concurrent-"));
  const dbPath = join(directory, "test.db");
  const first = new WalletStore(dbPath);
  const from = first.createAccount();
  const to = first.createAccount();
  first.deposit(from.id, 1000);
  const second = new WalletStore(dbPath);
  try {
    const outcomes = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) => Promise.resolve().then(() =>
        (i % 2 ? first : second).transfer(from.id, to.id, 100),
      )),
    );
    assert.equal(outcomes.filter((result) => result.status === "fulfilled").length, 10);
    assert.equal(first.getBalance(from.id).balancePaise, 0);
    assert.equal(first.getBalance(to.id).balancePaise, 1000);
  } finally {
    first.close();
    second.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
