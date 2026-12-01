import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { POST as createAccount } from "../src/app/api/accounts/route";
import { GET as readBalance } from "../src/app/api/accounts/[id]/balance/route";
import { POST as deposit } from "../src/app/api/accounts/[id]/deposits/route";
import { POST as transfer } from "../src/app/api/transfers/route";
import { closeWalletStoreForTests, resetWalletStoreForTests } from "../src/lib/wallet";

function jsonRequest(url: string, body: unknown, key?: string) {
  const headers = new Headers({ "content-type": "application/json" });
  if (key) headers.set("Idempotency-Key", key);
  return new Request(url, { method: "POST", headers, body: JSON.stringify(body) });
}

test("serves a transfer that works and refuses one that would overdraw", async () => {
  const directory = mkdtempSync(join(tmpdir(), "wallet-http-"));
  resetWalletStoreForTests(join(directory, "wallet.db"));
  try {
    const created = await createAccount();
    assert.equal(created.status, 201);
    assert.match(created.headers.get("Location") ?? "", /\/api\/accounts\/.+\/balance$/);
    const source = (await created.json()) as { id: string; balancePaise: number };
    assert.equal(source.balancePaise, 0);

    const destinationResponse = await createAccount();
    const destination = (await destinationResponse.json()) as { id: string };

    const deposited = await deposit(jsonRequest("http://wallet.test/deposit", { amountPaise: 2500 }, "deposit-1"), {
      params: Promise.resolve({ id: source.id }),
    });
    assert.equal(deposited.status, 200);
    assert.equal(((await deposited.json()) as { balancePaise: number }).balancePaise, 2500);

    const invalid = await deposit(
      new Request("http://wallet.test/deposit", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{",
      }),
      { params: Promise.resolve({ id: source.id }) },
    );
    assert.equal(invalid.status, 400);
    assert.equal(((await invalid.json()) as { error: { code: string } }).error.code, "invalid_request");

    const moved = await transfer(
      jsonRequest(
        "http://wallet.test/transfers",
        { fromAccountId: source.id, toAccountId: destination.id, amountPaise: 900 },
        "pay-1",
      ),
    );
    assert.equal(moved.status, 200);
    const receipt = (await moved.json()) as {
      from: { balancePaise: number };
      to: { balancePaise: number };
    };
    assert.equal(receipt.from.balancePaise, 1600);
    assert.equal(receipt.to.balancePaise, 900);
    assert.equal(moved.headers.get("Idempotency-Replayed"), null);

    const replay = await transfer(
      jsonRequest(
        "http://wallet.test/transfers",
        { fromAccountId: source.id, toAccountId: destination.id, amountPaise: 900 },
        "pay-1",
      ),
    );
    assert.equal(replay.status, 200);
    assert.equal(replay.headers.get("Idempotency-Replayed"), "true");
    assert.deepEqual(await replay.json(), receipt);

    const refused = await transfer(
      jsonRequest(
        "http://wallet.test/transfers",
        { fromAccountId: source.id, toAccountId: destination.id, amountPaise: 10_000 },
        "pay-2",
      ),
    );
    assert.equal(refused.status, 409);
    assert.equal(((await refused.json()) as { error: { code: string } }).error.code, "insufficient_funds");

    const balance = await readBalance(new Request("http://wallet.test/balance"), {
      params: Promise.resolve({ id: source.id }),
    });
    assert.equal(balance.status, 200);
    assert.equal(((await balance.json()) as { balancePaise: number }).balancePaise, 1600);

    const missing = await readBalance(new Request("http://wallet.test/balance"), {
      params: Promise.resolve({ id: "missing-account" }),
    });
    assert.equal(missing.status, 404);
    assert.equal(((await missing.json()) as { error: { code: string } }).error.code, "account_not_found");
  } finally {
    closeWalletStoreForTests();
    rmSync(directory, { recursive: true, force: true });
  }
});
