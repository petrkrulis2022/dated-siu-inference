import { describe, expect, it } from "vitest";
import { PAYMENT_NETWORK_FACTS as SERVER_FACTS } from "@touchstone/mcp-server/dist/settlement-csv.js";
import { PAYMENT_NETWORKS } from "./payments.js";

// The console cannot import the server package at run time (its Worker has to stay small and free of
// Node dependencies), so it carries its own copy of the table of networks payments can arrive on. This
// pins the copy to the server's own, so a network added there cannot be missed here.
describe("the console's table of payment networks", () => {
  it("is exactly the server's: same networks, chains, mainnet flags, assets and decimals", () => {
    expect(new Map(PAYMENT_NETWORKS)).toEqual(new Map(SERVER_FACTS));
  });
});
