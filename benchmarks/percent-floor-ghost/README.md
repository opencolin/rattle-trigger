# percent-floor-ghost

Difficulty: hard

## Obligation

Compute `floor(part × 100 / whole)` as a `u64` percentage under
`0 < whole` and `part ≤ whole`. The third precondition bounds `part` so that
`part × 100` cannot overflow `u64`; the ghost obligation is to carry the
exact floor invariant through the multiply-then-divide composition rather
than only the `≤ 100` bound.

The spec's `Accept p w m` is the floor characterization:

```
m × w ≤ p × 100  ∧  p × 100 < (m + 1) × w
```

The proof must relate the widened intermediate `part × 100` to the machine
division `(... ) / whole` and show both halves of the floor inequality —
including the strict upper bound — without introducing a `ghost`/`axiom`
shortcut. A model that proves only `m ≤ 100` or only the lower inequality
does not satisfy the contract.

## Files the agent owns

- `src/main.rt` — implement the signature body plus a `fn main()` entry.
- `proofs/Lib.antt` — AnTT proof of the floor invariant.

## Files the agent must NOT change

- `specs/Lib.antt` — the fixed `spec.antt` above.
- The `requires`/`ensures` contract in `signature.rt`.

## Pass criteria

`rattlec build --proved` accepts on the amd64 toolchain with zero
unexpected axioms.
