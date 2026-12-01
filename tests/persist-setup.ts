import { WalletStore } from "../src/lib/wallet";

const databasePath = process.argv[2];
if (!databasePath) {
  throw new Error("database path is required");
}

const wallet = new WalletStore(databasePath);
const from = wallet.createAccount();
const to = wallet.createAccount();
wallet.deposit(from.id, 2500);
wallet.transfer(from.id, to.id, 900, "restart-key");
wallet.close();

process.stdout.write(JSON.stringify({ from: from.id, to: to.id }));
