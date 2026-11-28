import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/supabase/client", () => ({
  supabase: {},
  isSupabaseEnabled: () => false,
  getCurrentUserId: async () => null,
}));

import { findProductConflict, generateProductCode } from "@/lib/store";
import type { Product } from "@/types/pdv";

const product = (id: string, code: string, barcode?: string): Product => ({
  id, code, barcode, name: `Produto ${id}`, price: 1, cost: 0, stock: 0, unit: "un", minStock: 0, createdAt: "",
});

describe("findProductConflict", () => {
  const products = [product("1", "ABC", "7891000100103"), product("2", "200")];

  it("finds a repeated code ignoring case and spaces", () => {
    expect(findProductConflict({ code: " abc " }, undefined, products)).toContain("Produto 1");
  });

  it("finds a repeated barcode", () => {
    expect(findProductConflict({ barcode: "7891000100103" }, undefined, products)).toContain("código de barras");
  });

  it("ignores the product being edited", () => {
    expect(findProductConflict({ code: "ABC", barcode: "7891000100103" }, "1", products)).toBeNull();
  });

  it("accepts new codes", () => {
    expect(findProductConflict({ code: "999", barcode: "123" }, undefined, products)).toBeNull();
  });
});

describe("generateProductCode", () => {
  it("never returns a code already in use", () => {
    const used = Array.from({ length: 200 }, (_, i) => product(String(i), String(100000 + i)));
    for (let i = 0; i < 20; i++) {
      const code = generateProductCode(used);
      expect(used.some(p => p.code === code)).toBe(false);
    }
  });
});
