import { describe, expect, it } from "vitest";
import {
  catalogProbeLabel,
  createCatalogLoader,
  menuStatusLabel,
  type CatalogSnapshot,
  type ModelCatalog,
} from "@/components/app/model-catalog";
import type { CatalogModel } from "@/lib/models/catalog-shared";

const list = (id: string): ModelCatalog => ({
  groq: [{ id, name: id, provider: "groq", modality: "text" }],
  bedrock: [], ollama: [], openai: [], anthropic: [], google: [], xai: [], errors: [],
});

function setup() {
  const calls: { fresh: boolean; answer: (v: ModelCatalog | null) => void; fail: () => void }[] = [];
  let snapshot: CatalogSnapshot | undefined;
  const loader = createCatalogLoader(
    fresh => new Promise((resolve, reject) => {
      calls.push({ fresh, answer: resolve, fail: () => reject(new Error("offline")) });
    }),
    next => { snapshot = next; },
  );
  return { loader, calls, state: () => snapshot! };
}

describe("model list requests", () => {
  it("shares one request between many ordinary loads, then reuses the list", async () => {
    const { loader, calls } = setup();
    const pending = Array.from({ length: 40 }, () => loader.ensureLoaded());
    void loader.reload();
    expect(calls).toHaveLength(1);
    calls[0]!.answer(list("a"));
    await Promise.all(pending);
    await loader.ensureLoaded();
    expect(calls).toHaveLength(1);
  });

  it("does not let an ordinary load replace a refresh, and the newest answer wins", async () => {
    const { loader, calls, state } = setup();
    const first = loader.ensureLoaded();
    const fresh = loader.refresh();
    void loader.ensureLoaded();
    expect(calls.map(c => c.fresh)).toEqual([false, true]);
    calls[1]!.answer(list("new"));
    await fresh;
    calls[0]!.answer(list("old"));
    await first;
    expect(state().catalog.groq[0]!.id).toBe("new");
    expect(state().loading).toBe(false);
  });

  it("keeps the last good list when a request fails", async () => {
    const { loader, calls, state } = setup();
    const ok = loader.ensureLoaded();
    calls[0]!.answer(list("a"));
    await ok;
    const bad = loader.refresh();
    calls[1]!.fail();
    expect(await bad).toBeNull();
    expect(state()).toMatchObject({ failed: true, hasList: true });
    expect(state().catalog.groq[0]!.id).toBe("a");
  });

  it("reports a first failure as no list and tries again when asked", async () => {
    const { loader, calls, state } = setup();
    const bad = loader.ensureLoaded();
    calls[0]!.answer(null);
    await bad;
    expect(state()).toMatchObject({ failed: true, hasList: false, loaded: true });
    void loader.ensureLoaded();
    expect(calls).toHaveLength(2);
  });
});

describe("a model that needs a re-check", () => {
  const base: CatalogModel = { id: "m", name: "M", provider: "bedrock", modality: "text", verification: "unverified" };

  it("reads differently from one never enabled", () => {
    expect(menuStatusLabel({ ...base, needsRecheck: true })).toBe("Needs a re-check");
    expect(catalogProbeLabel({ ...base, needsRecheck: true })).toBe("Test");
    expect(menuStatusLabel(base)).toContain("Not in chat yet");
    expect(catalogProbeLabel(base)).toBe("Enable");
  });
});
