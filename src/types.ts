type A = `0x${string}`;

/** One coin in a position: what it is there for, how much, its dollars (0 with no price). */
export type Part = { type: "deposit" | "loan" | "reward" | "staked"; token: A; symbol: string; amount: number; usd: number };

/** A position as a protocol reader gives it. */
export type Found = { id: string; chainId: number; name: string; protocol: string; parts: Part[]; receipts: A[]; url?: string; holder?: A };

/** A position as Instant Wallet's /api/positions gives it (its `Position` type), plus the parts. */
export type Position = {
  id: string;
  chainId: number;
  name: string;
  protocol: string;
  type: string; // the biggest part's
  usd: number; // loans count against it
  tokens: string[];
  receipts: string[];
  url?: string;
  holder?: string; // a contract the wallet owns, when the position sits there and not in the wallet itself
  parts: Part[];
};

export function shape(f: Found): Position {
  const parts = f.parts.filter(p => p.amount > 0);
  const top = [...parts].sort((a, b) => b.usd - a.usd)[0];
  return {
    id: f.id,
    chainId: f.chainId,
    name: f.name,
    protocol: f.protocol,
    type: top?.type ?? "deposit",
    usd: parts.reduce((s, p) => s + (p.type === "loan" ? -p.usd : p.usd), 0),
    tokens: [...new Set(parts.map(p => p.symbol))],
    receipts: f.receipts.map(r => r.toLowerCase()),
    url: f.url,
    ...(f.holder ? { holder: f.holder.toLowerCase() } : {}),
    parts,
  };
}
