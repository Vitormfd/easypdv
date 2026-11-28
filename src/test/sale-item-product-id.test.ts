import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/supabase/client", () => ({
  supabase: {},
  isSupabaseEnabled: () => false,
  getCurrentUserId: async () => null,
}));

import { toRemoteProductId, fromRemoteProductId } from "@/lib/supabase/services/sales";

describe("sale item product_id mapping", () => {
  const uuid = "3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b";

  it("keeps real product UUIDs", () => {
    expect(toRemoteProductId(uuid)).toBe(uuid);
    expect(fromRemoteProductId(uuid, "Arroz")).toBe(uuid);
  });

  it("sends synthetic ids as null", () => {
    expect(toRemoteProductId("manual_debt")).toBeNull();
    expect(toRemoteProductId("import")).toBeNull();
    expect(toRemoteProductId("")).toBeNull();
    expect(toRemoteProductId(undefined)).toBeNull();
  });

  it("restores synthetic ids from null rows", () => {
    expect(fromRemoteProductId(null, "Saldo importado (importação)")).toBe("import");
    expect(fromRemoteProductId(null, "Debito manual")).toBe("manual_debt");
  });
});
