/**
 * @vitest-environment happy-dom
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComplexityTiersEditor, type ComplexityTiersBind } from "@/components/app/complexity-tiers-editor";
import { savedChoiceNote, savedModelProblem } from "@/lib/models/tier-assignment";

afterEach(() => {
  cleanup();
});

function bind(over: Partial<ComplexityTiersBind>): ComplexityTiersBind {
  return {
    modelSelectionMode: "auto",
    onModelSelectionModeChange: vi.fn(),
    modeModelOverrides: { Max: "saved-model" },
    onAssignTier: vi.fn(),
    fixedModelId: "saved-model",
    onFixedModelIdChange: vi.fn(),
    lastRoute: null,
    chatCatalogModels: [{ id: "local", name: "local", provider: "ollama" }],
    labelFor: id => id,
    providerFor: () => "bedrock",
    displayModelFor: () => "local",
    tierStatus: id => ({ ready: id === "local", notForChat: false }),
    modelFor: () => ({ id: "saved-model", name: "saved", provider: "bedrock", needsRecheck: true }),
    cloudDefaultsWillRun: false,
    groqCatalogReady: false,
    ollamaCatalogReady: true,
    bedrockCatalogReady: false,
    localFallbackModel: "local",
    ...over,
  } as ComplexityTiersBind;
}

describe("saved tier choices", () => {
  it("words the reason", () => {
    expect(savedModelProblem(null, false)).toBe("couldn't be checked");
    expect(savedModelProblem(null, true)).toBe("not listed right now");
    expect(savedModelProblem({ needsRecheck: true }, true)).toBe("needs a re-check");
    expect(savedChoiceNote("X", "check failed", "Y")).toBe("Saved: X · check failed. Using Y for now.");
  });

  it("shows the saved choice and what is used instead, without changing it", () => {
    const onAssignTier = vi.fn();
    render(<ComplexityTiersEditor variant="rail" {...bind({ onAssignTier })} />);
    expect(screen.getByText("Saved: saved-model · needs a re-check. Using local for now.")).toBeTruthy();
    expect(onAssignTier).not.toHaveBeenCalled();
  });

  it("asks before replacing all five", () => {
    const onAssignTier = vi.fn();
    render(<ComplexityTiersEditor variant="rail" {...bind({ onAssignTier })} />);
    const start = () => fireEvent.click(screen.getByText("Use local model for all tiers"));
    start();
    fireEvent.click(screen.getByText("Cancel"));
    expect(onAssignTier).not.toHaveBeenCalled();
    start();
    fireEvent.click(screen.getByText("Replace all five"));
    expect(onAssignTier).toHaveBeenCalledTimes(5);
  });

  it("keeps keyboard focus after the confirm step closes", () => {
    render(<ComplexityTiersEditor variant="rail" {...bind({})} />);
    const trigger = () => screen.getByText("Use local model for all tiers");
    fireEvent.click(trigger());
    fireEvent.click(screen.getByText("Cancel"));
    expect(document.activeElement).toBe(trigger());
    fireEvent.click(trigger());
    fireEvent.keyDown(screen.getByText("Cancel"), { key: "Escape" });
    expect(document.activeElement).toBe(trigger());
    fireEvent.click(trigger());
    fireEvent.click(screen.getByText("Replace all five"));
    expect(document.activeElement).toBe(screen.getByText("Complexity tiers"));
  });

  it("says the list couldn't load, never that nothing is set up", () => {
    render(
      <ComplexityTiersEditor
        variant="rail"
        {...bind({ catalogFailed: true, catalogHasList: false, onRetryCatalog: vi.fn(), chatCatalogModels: [], ollamaCatalogReady: false, localFallbackModel: null })}
      />,
    );
    expect(screen.getByText("Couldn't load models.")).toBeTruthy();
    expect(screen.getByText("Retry")).toBeTruthy();
    expect(screen.queryByText(/No cloud or local chat model/)).toBeNull();
    expect(screen.queryByText("Use local model for all tiers")).toBeNull();
  });
});
