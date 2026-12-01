# Wallet service

A small Next.js API that stores integer paise balances in SQLite. Transfers use an immediate SQLite transaction, so concurrent requests cannot overspend an account. SQLite also persists accounts and balances across restarts. Deposit and transfer requests accept an optional `Idempotency-Key` header.

## Run

Requires Node.js 22.13 or newer (uses the built-in `node:sqlite` module).

```sh
npm install
npm run dev
```

The service listens on `http://localhost:3000`; data is stored in `wallet.db` (override with `DATABASE_PATH`).

## API

- `POST /api/accounts` — create an account.
- `POST /api/accounts/:id/deposits` with `{"amountPaise": 500}` — deposit.
- `POST /api/transfers` with `{"fromAccountId":"…","toAccountId":"…","amountPaise":100}` — transfer.
- `GET /api/accounts/:id/balance` — read a balance.

Amounts must be positive safe integers in paise. Transfers that lack funds return `409`; missing accounts return `404`; invalid requests return `400`. Reusing an idempotency key with a different request returns `409`.

Run the tests with `npm test` and TypeScript checks with `npm run typecheck`.

## One thing I would change

For a production multi-instance deployment, I would move SQLite behind a managed database and add authentication and per-account authorization.
