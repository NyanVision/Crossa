import { isUuid, sessionIdFromVerifiedJwt } from "./push.ts";

interface PhotoEntry { name: string; id: string | null }
export interface AccountDeletionBackend {
  verifyUser: (token: string) => Promise<string | null>;
  sessionIsActive: (userId: string, sessionId: string) => Promise<boolean>;
  listPhotos: (bucket: string, prefix: string, limit: number) => Promise<PhotoEntry[]>;
  removePhotos: (bucket: string, paths: string[]) => Promise<void>;
  revokeSessions: (token: string) => Promise<void>;
  deleteUser: (userId: string) => Promise<void>;
}

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};
const reply = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status, headers });

async function removePhotoPrefix(
  backend: AccountDeletionBackend, bucket: string, prefix: string,
  budget: { remaining: number }, depth = 0,
): Promise<void> {
  if (depth > 10) throw new Error("Photo folder depth limit reached");
  for (;;) {
    if (--budget.remaining < 0) throw new Error("Photo cleanup limit reached");
    // Always drain the first page: advancing an offset after deletion skips files.
    const entries = await backend.listPhotos(bucket, prefix, 100);
    if (!entries.length) return;
    const files: string[] = [];
    for (const entry of entries) {
      if (!entry.name || entry.name === "." || entry.name === ".." || entry.name.includes("/")) {
        throw new Error("Invalid photo object name");
      }
      const path = `${prefix}/${entry.name}`;
      if (entry.id) files.push(path);
      else await removePhotoPrefix(backend, bucket, path, budget, depth + 1);
    }
    if (files.length) await backend.removePhotos(bucket, files);
  }
}

export function createAccountDeletionHandler(makeBackend: () => AccountDeletionBackend) {
  return async (request: Request): Promise<Response> => {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    if (request.method !== "POST") return reply(405, { error: "Method not allowed" });
    const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
    if (!token) return reply(401, { error: "Sign in before deleting your account." });

    let backend: AccountDeletionBackend;
    let userId: string | null;
    try {
      backend = makeBackend();
      userId = await backend.verifyUser(token);
    } catch {
      return reply(503, { error: "Account deletion is temporarily unavailable. Please try again." });
    }
    if (!userId || !isUuid(userId)) return reply(401, { error: "Invalid or expired session. Sign in again." });
    // Read the session claim only after Auth has verified this exact token.
    const sessionId = sessionIdFromVerifiedJwt(token);
    if (!sessionId) return reply(401, { error: "A current sign-in session is required." });
    try {
      if (!await backend.sessionIsActive(userId, sessionId)) {
        return reply(401, { error: "This session has ended. Sign in again." });
      }
    } catch {
      return reply(503, { error: "Could not verify your session. Please try again." });
    }

    try {
      const budget = { remaining: 1000 };
      for (const bucket of ["profile-photos", "avatars"]) {
        await removePhotoPrefix(backend, bucket, userId, budget);
      }
    } catch {
      return reply(500, { error: "Could not finish removing account photos. Your account still exists; please try again." });
    }
    try {
      await backend.revokeSessions(token);
    } catch {
      return reply(500, { error: "Could not revoke account sessions. Your account still exists; please try again." });
    }
    try {
      await backend.deleteUser(userId);
    } catch {
      return reply(500, { error: "Account deletion did not finish. Sign in again and retry." });
    }
    return reply(200, { deleted: true });
  };
}
