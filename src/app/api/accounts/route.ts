import { errorResponse, getWalletStore } from "@/lib/wallet";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST() {
  try {
    const account = getWalletStore().createAccount();
    return Response.json(account, {
      status: 201,
      headers: { Location: `/api/accounts/${account.id}/balance` },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
