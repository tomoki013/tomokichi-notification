import type { Provider, DeliveryResult } from "../../contracts/index.ts";

export class MockProvider implements Provider {
  async send(address: string): Promise<DeliveryResult> {
    return address === "fail" ? { status: "failed", code: "mock_failure" } : { status: "sent" };
  }

  async health() {
    return true;
  }
}
