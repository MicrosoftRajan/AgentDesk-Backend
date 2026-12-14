/* Plan 70b: prices for eval cost estimates and the spending cap, in USD per 1M tokens.

Fill these from the hf:verify report (Hugging Face) and your Cohere dashboard. A paid run refuses to
start for a model that isn't listed here unless --price-in and --price-out are given. */

export type Price = { input: number; output: number; source: string };

export const PRICES_USD_PER_1M: Record<string, Price> = {
  "fake-oracle": { input: 0, output: 0, source: "offline" },
  "Qwen/Qwen3-14B:deepinfra": { input: 0.12, output: 0.24, source: "router /v1/models, 2026-12-13 (units assumed USD per 1M)" },
  "Qwen/Qwen3-32B:deepinfra": { input: 0.08, output: 0.28, source: "router /v1/models, 2026-12-13 (units assumed USD per 1M)" },
  /* ASSUMED: Command A's former public list price; cohere.com/pricing no longer shows it. Replace with
  the price from your Cohere dashboard before relying on cost numbers. */
  "command-a-03-2025": { input: 2.5, output: 10, source: "ASSUMED former list price; confirm in your Cohere dashboard" },
};

export const costUsd = (price: Price, inputTokens: number, outputTokens: number) =>
  (price.input * inputTokens + price.output * outputTokens) / 1_000_000;
