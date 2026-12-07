import { createClient } from "npm:@supabase/supabase-js@2.117.3";
import { createAccountDeletionHandler } from "../_shared/accountDeletion.ts";

Deno.serve(createAccountDeletionHandler(() => {
  const url = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !serviceRoleKey) throw new Error("Account deletion is not configured");
  const admin = createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return {
    async verifyUser(token) {
      const { data, error } = await admin.auth.getUser(token);
      if (error) {
        if (error.status && [400, 401, 403, 422].includes(error.status)) return null;
        throw error;
      }
      return data.user?.id ?? null;
    },
    async sessionIsActive(userId, sessionId) {
      const { data, error } = await admin.rpc("account_deletion_session_is_active", {
        p_user_id: userId, p_session_id: sessionId,
      });
      if (error) throw error;
      return data === true;
    },
    async listPhotos(bucket, prefix, limit) {
      const { data, error } = await admin.storage.from(bucket).list(prefix, {
        limit, offset: 0, sortBy: { column: "name", order: "asc" },
      });
      if (error) throw error;
      return (data ?? []).map((entry) => ({ name: entry.name, id: entry.id ?? null }));
    },
    async removePhotos(bucket, paths) {
      const { error } = await admin.storage.from(bucket).remove(paths);
      if (error) throw error;
    },
    async revokeSessions(token) {
      const { error } = await admin.auth.admin.signOut(token, "global");
      if (error) throw error;
    },
    async deleteUser(userId) {
      const { error } = await admin.auth.admin.deleteUser(userId);
      if (error) throw error;
    },
  };
}));
