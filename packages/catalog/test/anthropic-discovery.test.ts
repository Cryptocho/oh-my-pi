import { expect, it } from "bun:test";
import { PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models";

it("does not expose direct Anthropic model discovery", () => {
	expect(PROVIDER_DESCRIPTORS.some(descriptor => descriptor.providerId === "anthropic")).toBe(false);
});
