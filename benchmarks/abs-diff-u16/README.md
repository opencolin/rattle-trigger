# abs-diff-u16

Difficulty: medium-hard

## Obligation

Return the absolute difference `|a − b|` of two `u16` values. There is no
precondition; the function is total on all inputs. The spec is a
disjunction: either `a ≤ b ∧ m = b − a` or `b ≤ a ∧ m = a − b`, and the two
cases overlap exactly when `a = b` (both give `m = 0`).

The implementation must branch — or use a wrapping subtraction plus
conditional negation — and the proof must establish the *exact* value in
each branch, not merely a bound. An implementation that returns `a - b` or
`b - a` unconditionally underflows on half the domain and cannot satisfy
the contract.

## Files the agent owns

- `src/main.rt` — implement the signature body plus a `fn main()` entry.
- `proofs/Lib.antt` — AnTT proof discharging both disjuncts of `Accept`.

## Files the agent must NOT change

- `specs/Lib.antt` — the fixed `spec.antt` above.
- The `requires`/`ensures` contract in `signature.rt` (there is no
  `requires`; do not add one to shrink the domain).

## Pass criteria

`rattlec build --proved` accepts on the amd64 toolchain with zero
unexpected axioms.
