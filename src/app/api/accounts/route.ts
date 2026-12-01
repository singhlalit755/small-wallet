import { errorResponse, getWalletStore } from "@/lib/wallet";

export const runtime = "nodejs";

export async function POST() {
  try {
    return Response.json(getWalletStore().createAccount(), { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
}
