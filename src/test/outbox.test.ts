import { describe, it, expect, vi, beforeEach } from "vitest";

const memory = vi.hoisted(() => ({ data: new Map<string, string>(), owner: "user-1" as string | null }));

vi.mock("@/lib/persist", () => ({
  storage: {
    getItem: (key: string) => memory.data.get(key) ?? null,
    setItem: (key: string, value: string) => { memory.data.set(key, value); },
    removeItem: (key: string) => { memory.data.delete(key); },
  },
  getStorageOwner: () => memory.owner,
}));

import {
  applyStockOverlay,
  collectOverlayEntries,
  configureOutbox,
  enqueue,
  flushOutbox,
  getDoneEntries,
  getOutboxStatus,
  getPendingEntries,
  resetOutboxForTests,
  sumDebtDeltas,
  withOutboxPaused,
  type OutboxOp,
} from "@/lib/outbox";
import type { Sale } from "@/types/pdv";

const sale = (id: string, productId = "p1", customerId?: string): Sale => ({
  id, items: [{ productId, productName: "X", quantity: 1, unitPrice: 1, subtotal: 1 }],
  total: 1, payments: [{ method: "dinheiro", amount: 1 }], paymentMethod: "dinheiro",
  customerId, createdAt: "2026-11-29T10:00:00Z",
});

const finalize = (id: string, productId?: string, customerId?: string): OutboxOp =>
  ({ type: "sale.finalize", sale: sale(id, productId, customerId), applyStock: true });

beforeEach(() => {
  memory.data.clear();
  memory.owner = "user-1";
  resetOutboxForTests();
  vi.useRealTimers();
});

describe("outbox", () => {
  it("sends entries in order and keeps them as done", async () => {
    const sent: string[] = [];
    configureOutbox({ execute: async (op) => { sent.push(op.type); return { ok: true }; }, getUserId: async () => "user-1" });
    enqueue({ type: "product.create", product: { id: "p1" } as never, initialStock: 0 });
    enqueue(finalize("s1"));

    await flushOutbox();

    expect(sent).toEqual(["product.create", "sale.finalize"]);
    expect(getPendingEntries()).toHaveLength(0);
    expect(getDoneEntries().map((e) => e.op.type)).toEqual(["product.create", "sale.finalize"]);
    expect(getOutboxStatus().state).toBe("idle");
  });

  it("keeps everything when the internet is down", async () => {
    const execute = vi.fn(async () => { throw new TypeError("Failed to fetch"); });
    configureOutbox({ execute, getUserId: async () => "user-1" });
    enqueue(finalize("s1"));
    enqueue(finalize("s2", "p2"));

    await flushOutbox();

    expect(execute).toHaveBeenCalledTimes(1); // para na primeira falha de rede
    expect(getPendingEntries()).toHaveLength(2);
    expect(getPendingEntries()[0].attempts).toBe(0);
    expect(getOutboxStatus().state).toBe("offline");
  });

  it("holds back only the entries that depend on a failed one", async () => {
    const sent: string[] = [];
    configureOutbox({
      execute: async (op) => {
        if (op.type === "product.create") throw { code: "23505", message: "duplicate key value violates unique constraint products_user_id_code_key" };
        if (op.type === "sale.finalize") sent.push(op.sale.id);
      },
      getUserId: async () => "user-1",
    });
    enqueue({ type: "product.create", product: { id: "p1" } as never, initialStock: 0 });
    enqueue(finalize("needs-p1", "p1"));
    enqueue(finalize("other", "p2"));

    await flushOutbox();

    expect(sent).toEqual(["other"]);
    const pending = getPendingEntries();
    expect(pending.map((e) => e.op.type)).toEqual(["product.create", "sale.finalize"]);
    expect(pending[0].lastError).toContain("código");
    expect(pending[0].nextAttemptAt).toBeGreaterThan(Date.now());
    expect(getOutboxStatus().state).toBe("error");
  });

  it("waits before retrying a failed entry unless forced", async () => {
    let fail = true;
    const execute = vi.fn(async () => { if (fail) throw new Error("boom"); });
    configureOutbox({ execute, getUserId: async () => "user-1" });
    enqueue(finalize("s1"));

    await flushOutbox();
    fail = false;
    await flushOutbox();
    expect(execute).toHaveBeenCalledTimes(1);

    await flushOutbox({ force: true });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(getPendingEntries()).toHaveLength(0);
  });

  it("stops and reports when the database was not migrated", async () => {
    const execute = vi.fn(async () => { throw { code: "PGRST202", message: "Could not find the function public.pdv_finalize_sale" }; });
    configureOutbox({ execute, getUserId: async () => "user-1" });
    enqueue(finalize("s1"));
    enqueue(finalize("s2", "p2"));

    await flushOutbox();

    expect(execute).toHaveBeenCalledTimes(1);
    expect(getOutboxStatus().state).toBe("migration");
    expect(getPendingEntries()).toHaveLength(2);
  });

  it("does not send another account's queue", async () => {
    const execute = vi.fn(async () => undefined);
    configureOutbox({ execute, getUserId: async () => "user-2" });
    enqueue(finalize("s1"));

    await flushOutbox();

    expect(execute).not.toHaveBeenCalled();
    expect(getPendingEntries()).toHaveLength(1);
  });

  it("does not confirm anything while a server snapshot is being read", async () => {
    const execute = vi.fn(async () => undefined);
    configureOutbox({ execute, getUserId: async () => "user-1" });
    enqueue(finalize("s1"));

    await withOutboxPaused(async () => {
      await flushOutbox();
      expect(execute).not.toHaveBeenCalled();
    });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
  });
});

describe("overlay", () => {
  it("adds operations the snapshot does not have yet", async () => {
    configureOutbox({ execute: async (op) => (op.type === "stock.movement" ? { delta: -2 } : null), getUserId: async () => "user-1" });

    enqueue(finalize("old"), { stockDeltas: { p1: -1 } });
    await flushOutbox();
    const snapshotFrom = Date.now() + 1; // foto tirada depois da venda "old"

    await new Promise((r) => setTimeout(r, 5));
    enqueue({ type: "stock.movement", movement: { id: "m1", productId: "p1", mode: "set", quantity: 8, origin: "inventario", createdAt: "" } },
      { stockSet: { productId: "p1", value: 8 } });
    await flushOutbox(); // inventário enviado depois da foto: servidor respondeu delta -2
    enqueue(finalize("new"), { stockDeltas: { p1: -3 }, debtDeltas: { c1: 10 } });

    const entries = collectOverlayEntries(snapshotFrom);
    expect(entries.map((e) => e.op.type)).toEqual(["stock.movement", "sale.finalize"]);

    const stock = applyStockOverlay(new Map([["p1", 10], ["p2", 4]]), entries);
    expect(stock.get("p1")).toBe(5); // 10 - 2 (inventário) - 3 (venda pendente)
    expect(stock.get("p2")).toBe(4);
    expect(sumDebtDeltas(entries)).toEqual({ c1: 10 });
  });

  it("uses the counted value for an inventory that was not sent yet", () => {
    enqueue(finalize("a"), { stockDeltas: { p1: -1 } });
    enqueue({ type: "stock.movement", movement: { id: "m", productId: "p1", mode: "set", quantity: 20, origin: "inventario", createdAt: "" } },
      { stockSet: { productId: "p1", value: 20 } });
    enqueue(finalize("b"), { stockDeltas: { p1: -2 } });

    const stock = applyStockOverlay(new Map([["p1", 7]]), collectOverlayEntries(0));
    expect(stock.get("p1")).toBe(18);
  });
});
