import { fileURLToPath } from "node:url";
export default [{
    command: process.execPath, args: [fileURLToPath(new URL("./server.mjs", import.meta.url))],
    actions: [
      { label: "Read simulated USDC balance", requirePin: false, tool: "balance", input: {} },
      ...["SPY", "VTI"].map(symbol => ({ label: "Simulate a 25 dollar market buy of " + symbol, tool: "paper_buy", input: { symbol } })),
    ],
  }];
