import { errorResponse, getWalletStore } from "@/lib/wallet";

export const runtime = "nodejs";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const body = await request.json();
    return Response.json(
      getWalletStore().deposit((await params).id, body.amountPaise, request.headers.get("Idempotency-Key") ?? undefined),
    );
  } catch (error) {
    return errorResponse(error);
  }
}
