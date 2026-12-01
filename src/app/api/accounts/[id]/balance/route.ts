import { errorResponse, getWalletStore } from "@/lib/wallet";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    return Response.json(getWalletStore().getBalance((await params).id));
  } catch (error) {
    return errorResponse(error);
  }
}
