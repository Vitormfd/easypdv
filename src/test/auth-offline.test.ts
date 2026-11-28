import { describe, it, expect, vi, beforeEach } from "vitest";
import { AuthRetryableFetchError } from "@supabase/supabase-js";

const auth = vi.hoisted(() => ({
  getSession: vi.fn(),
  getUser: vi.fn(),
}));

vi.mock("@/lib/supabase/client", () => ({ supabase: { auth } }));

import { getCurrentUser } from "@/lib/supabase/services/auth";

const sessionUser = { id: "user-1", email: "loja@example.com", user_metadata: { name: "Loja" } };
const networkError = new AuthRetryableFetchError("Failed to fetch", 0);

describe("getCurrentUser", () => {
  beforeEach(() => {
    localStorage.clear();
    auth.getSession.mockReset();
    auth.getUser.mockReset();
  });

  it("returns the server user when online", async () => {
    auth.getSession.mockResolvedValue({ data: { session: { user: sessionUser } }, error: null });
    auth.getUser.mockResolvedValue({ data: { user: sessionUser }, error: null });
    expect((await getCurrentUser())?.id).toBe("user-1");
  });

  it("keeps the local session when the server cannot be reached", async () => {
    auth.getSession.mockResolvedValue({ data: { session: { user: sessionUser } }, error: null });
    auth.getUser.mockResolvedValue({ data: { user: null }, error: networkError });
    expect((await getCurrentUser())?.id).toBe("user-1");
  });

  it("logs out when the server rejects the session", async () => {
    auth.getSession.mockResolvedValue({ data: { session: { user: sessionUser } }, error: null });
    auth.getUser.mockResolvedValue({ data: { user: null }, error: new Error("invalid JWT") });
    expect(await getCurrentUser()).toBeNull();
  });

  it("uses the saved session when an expired token cannot be refreshed offline", async () => {
    localStorage.setItem("sb-abc-auth-token", JSON.stringify({ access_token: "x", user: sessionUser }));
    auth.getSession.mockResolvedValue({ data: { session: null }, error: networkError });
    expect((await getCurrentUser())?.id).toBe("user-1");
  });

  it("stays logged out when there is no saved session", async () => {
    auth.getSession.mockResolvedValue({ data: { session: null }, error: null });
    expect(await getCurrentUser()).toBeNull();
    expect(auth.getUser).not.toHaveBeenCalled();
  });
});
