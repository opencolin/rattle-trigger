# slice-head-nonempty

Difficulty: medium

## Obligation

Return the first element of a fixed-capacity byte slice prefix. `xs` is a
`[u8; 16]` buffer and `n` is the live length; the contract promises the
prefix is nonempty (`0 < n ≤ 16`), so `xs[0]` is in bounds — but the
indexing expression must carry the proof that `0 < len xs` rather than a
runtime bounds check panic path.

The postcondition ties the result to the spec sequence: `result = xs ! 0`
under `0 < n ≤ len xs`. The interesting work is the AnTT side: deriving
index-in-bounds from the length preconditions without admitting an
unconditional `xs[0]` on an empty prefix.

## Files the agent owns

- `src/main.rt` — implement the signature body plus a `fn main()` entry.
- `proofs/Lib.antt` — AnTT proof of the indexing obligation.

## Files the agent must NOT change

- `specs/Lib.antt` — the fixed `spec.antt` above.
- The `requires`/`ensures` contract in `signature.rt`.

## Pass criteria

`rattlec build --proved` accepts on the amd64 toolchain with zero
unexpected axioms.
