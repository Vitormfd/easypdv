import { describe, it, expect } from "vitest";
import { mergeRecordLists, storage } from "@/lib/persist";

describe("mergeRecordLists", () => {
  it("keeps records from both lists and prefers the newer copy", () => {
    const base = JSON.stringify([{ id: "a", total: 1 }, { id: "b", total: 2 }]);
    const preferred = JSON.stringify([{ id: "b", total: 20 }, { id: "c", total: 3 }]);
    const merged = JSON.parse(mergeRecordLists(base, preferred));
    expect(merged).toEqual([{ id: "a", total: 1 }, { id: "b", total: 20 }, { id: "c", total: 3 }]);
  });

  it("falls back to the preferred list when the base is missing or invalid", () => {
    const preferred = JSON.stringify([{ id: "x" }]);
    expect(mergeRecordLists(undefined, preferred)).toBe(preferred);
    expect(JSON.parse(mergeRecordLists("not json", preferred))).toEqual([{ id: "x" }]);
  });
});

describe("storage without IndexedDB", () => {
  it("uses localStorage until initStorage succeeds", () => {
    storage.setItem("pdv_sales", "[]");
    expect(localStorage.getItem("pdv_sales")).toBe("[]");
    expect(storage.getItem("pdv_sales")).toBe("[]");
    storage.removeItem("pdv_sales");
    expect(localStorage.getItem("pdv_sales")).toBeNull();
  });
});
