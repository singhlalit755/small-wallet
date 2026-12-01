import { parentPort, workerData } from "node:worker_threads";
import { WalletError, WalletStore } from "../src/lib/wallet";

type WorkerInput = {
  databasePath: string;
  fromAccountId: string;
  toAccountId: string;
  amountPaise: number;
  attempts: number;
  idempotencyKey?: string;
  start: Int32Array;
};

type WorkerResult = {
  succeeded: number;
  refused: number;
  conflicts: number;
  unexpected: string[];
};

const input = workerData as WorkerInput;
const wallet = new WalletStore(input.databasePath);
const result: WorkerResult = { succeeded: 0, refused: 0, conflicts: 0, unexpected: [] };

try {
  parentPort?.postMessage({ type: "ready" });
  Atomics.wait(input.start, 0, 0);
  for (let attempt = 0; attempt < input.attempts; attempt++) {
    try {
      wallet.transfer(input.fromAccountId, input.toAccountId, input.amountPaise, input.idempotencyKey);
      result.succeeded += 1;
    } catch (error) {
      if (error instanceof WalletError && error.code === "insufficient_funds") result.refused += 1;
      else if (error instanceof WalletError && error.code === "idempotency_conflict") result.conflicts += 1;
      else result.unexpected.push(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  }
} catch (error) {
  result.unexpected.push(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
} finally {
  wallet.close();
  parentPort?.postMessage({ type: "done", ...result });
}
