/**
 * @vitest-environment happy-dom
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import { SettingsHub } from "@/components/app/settings-hub";

afterEach(cleanup);

describe("security policy that did not load", () => {
  it("offers Retry and nothing to save", () => {
    const retry = vi.fn();
    const props = {
      section: "workspace",
      onSectionChange: vi.fn(),
      safeTerms: [],
      piiSensitivity: "balanced",
      canEditSecurity: true,
      isAdmin: true,
      securityLoadFailed: true,
      onRetrySecurity: retry,
    } as unknown as ComponentProps<typeof SettingsHub>;
    render(<SettingsHub {...props} />);
    expect(screen.getByText("Couldn't load the security policy")).toBeTruthy();
    expect(screen.queryByText("Detection sensitivity")).toBeNull();
    expect(screen.queryByText("Safe terms")).toBeNull();
    fireEvent.click(screen.getByText("Retry"));
    expect(retry).toHaveBeenCalledOnce();
  });
});
