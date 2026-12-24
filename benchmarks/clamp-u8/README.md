# clamp-u8

Difficulty: easy-medium

## Obligation

Clamp a byte `x` into the inclusive range `[lo, hi]` under the precondition
`lo ≤ hi`. The postcondition requires the result to lie inside the range and
to equal one of `x`, `lo`, or `hi` — i.e. the implementation must pick a
boundary or pass `x` through, and the proof must discharge the case split.

A correct implementation is a two-way comparison chain; `if`/`else`
expressions or `min`/`max` compositions are both acceptable. The proof must
cover all three branches: below range, inside range, above range.

## Files the agent owns

- `src/main.rt` — implement the signature body plus a `fn main()` entry.
- `proofs/Lib.antt` — AnTT proof covering the branch cases.

## Files the agent must NOT change

- `specs/Lib.antt` — the fixed `spec.antt` above.
- The `requires`/`ensures` contract in `signature.rt`.

## Pass criteria

`rattlec build --proved` accepts on the amd64 toolchain with zero
unexpected axioms.
