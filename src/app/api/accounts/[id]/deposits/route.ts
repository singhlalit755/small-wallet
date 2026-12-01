import { idempotencyKey, jsonResult, readJsonObject, requireAmount } from "@/lib/http";
import { errorResponse, getWalletStore } from "@/lib/wallet";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const body = await readJsonObject(request);
    const result = getWalletStore().deposit((await params).id, requireAmount(body.amountPaise), idempotencyKey(request));
    return jsonResult(result.value, 200, result.replayed);
  } catch (error) {
    return errorResponse(error);
  }
}
