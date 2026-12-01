# Wallet service

A small HTTP API for accounts whose balances are integer paise. Creating an account, depositing, transferring, and reading a balance are the whole surface. A transfer that would make a balance negative is refused, and the two sides of a transfer commit together.

Balances live in SQLite. Closing the process and opening the same database file brings the accounts, balances, and idempotency records back. Deposit and transfer accept an optional `Idempotency-Key` header so a retry has the effect of the first request.

The contract is `openapi/wallet.openapi.yaml`. Runnable requests and assertions are in `postman/collections/wallet service`.

## Run

Requires Node.js 22.13 or newer (uses the built-in `node:sqlite` module).

```sh
npm install
npm run dev
```

The service listens on `http://localhost:3000`. Data is stored in `wallet.db` (override with `DATABASE_PATH`).

## API

- `POST /api/accounts` — create an account with a zero balance. `201` and a `Location` header.
- `POST /api/accounts/:id/deposits` with `{"amountPaise": 2500}` — deposit.
- `POST /api/transfers` with `{"fromAccountId":"…","toAccountId":"…","amountPaise":900}` — transfer.
- `GET /api/accounts/:id/balance` — current balance.

Amounts are positive safe integers in paise. JSON numbers only.

| Status | `error.code` | When |
| --- | --- | --- |
| 400 | `invalid_request`, `invalid_amount` | Malformed body, non-positive amount, or the same account on both sides. Does not consume an idempotency key. |
| 404 | `account_not_found` | An account id does not exist. |
| 409 | `insufficient_funds` | The source cannot cover the transfer. Balances are unchanged. |
| 409 | `idempotency_conflict` | The key was already used for a different request. |
| 503 | `busy` | The database lock was not acquired in time. Retry the same request. |

Errors are `{ "error": { "code": "…", "message": "…" } }`.

Sending the same `Idempotency-Key` with the same request returns the original body and `Idempotency-Replayed: true`. That includes a stored refusal: depositing more money later does not make the retry succeed. Use a new key to try again. A replayed body shows the balances from the original request, not a fresh read.

There is no authentication.

```sh
npm test
npm run typecheck
```

## One thing I would change

Idempotency keys are kept for the life of the database, and the service does not authenticate callers. For more than one machine I would put the same transactions on a server database, expire idempotency keys, and require per-account authorization.
