import { errorResponse, getWalletStore } from "@/lib/wallet";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    const body = await request.json();
    return Response.json(
      getWalletStore().transfer(
        body.fromAccountId,
        body.toAccountId,
        body.amountPaise,
        request.headers.get("Idempotency-Key") ?? undefined,
      ),
    );
  } catch (error) {
    return errorResponse(error);
  }
}
