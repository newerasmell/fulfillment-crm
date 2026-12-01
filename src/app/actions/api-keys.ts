"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { DomainError } from "@/server/accounts";
import { CreateApiKeyInput, createApiKey, revokeApiKey } from "@/server/api/keys";
import { ForbiddenError } from "@/server/auth/rbac";
import { actorFrom, requireAccountContext } from "@/server/auth/session";

/** Creates a read-only API key; the key is returned once (shown to the person, never again). */
export async function createApiKeyAction(
  raw: z.input<typeof CreateApiKeyInput>,
): Promise<{ ok: true; key: string } | { error: string }> {
  const ctx = await requireAccountContext("credentials.write");
  const input = CreateApiKeyInput.safeParse(raw);
  if (!input.success) return { error: "invalid" };
  try {
    const { key } = await createApiKey(actorFrom(ctx), input.data);
    revalidatePath("/settings/api-keys");
    return { ok: true, key };
  } catch (err) {
    if (err instanceof ForbiddenError) return { error: "forbidden" };
    throw err;
  }
}

export async function revokeApiKeyAction(id: string): Promise<{ ok: true } | { error: string }> {
  const ctx = await requireAccountContext("credentials.write");
  if (!z.string().min(1).max(64).safeParse(id).success) return { error: "invalid" };
  try {
    await revokeApiKey(actorFrom(ctx), id);
    revalidatePath("/settings/api-keys");
    return { ok: true };
  } catch (err) {
    if (err instanceof ForbiddenError) return { error: "forbidden" };
    if (err instanceof DomainError) return { error: err.code };
    throw err;
  }
}
