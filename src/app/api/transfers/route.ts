import { idempotencyKey, jsonResult, readJsonObject, requireAccountId, requireAmount } from "@/lib/http";
import { errorResponse, getWalletStore } from "@/lib/wallet";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    const body = await readJsonObject(request);
    const result = getWalletStore().transfer(
      requireAccountId(body.fromAccountId, "fromAccountId"),
      requireAccountId(body.toAccountId, "toAccountId"),
      requireAmount(body.amountPaise),
      idempotencyKey(request),
    );
    return jsonResult(result.value, 200, result.replayed);
  } catch (error) {
    return errorResponse(error);
  }
}
