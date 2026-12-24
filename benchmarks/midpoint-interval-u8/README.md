# midpoint-interval-u8

Difficulty: easy (Rattle-101 tier)

## Obligation

Given two ordered bytes `a ≤ b`, return a byte in the closed interval
`[a, b]`. The intended implementation is the midpoint rounded down, but the
contract only requires membership in the interval — the score is the proof,
not the rounding.

The naive `(a + b) / 2` overflows `u8` when `a + b > 255`; a correct
implementation widens or rearranges (for example `a + (b - a) / 2`).

## Files the agent owns

- `src/main.rt` — implement the signature body. Keep the `requires`/`ensures`
  lines and the `#[total]` attribute exactly as given in `signature.rt`;
  add a `fn main()` entry that exercises the function.
- `proofs/Lib.antt` — AnTT proof for the contract. The bundled
  `default_tactic` (`pub from Rattle.core.specs.Lemmas.Auto use auto as
  default_tactic`) pattern from Rattle 101 is expected to suffice.

## Files the agent must NOT change

- `specs/Lib.antt` — the fixed `spec.antt` above.
- The `requires`/`ensures` contract in `signature.rt`.

## Pass criteria

`rattlec build --proved` (a.k.a. `rattle-entry --proved`) accepts the
program on the amd64 toolchain and the proof introduces zero `axiom`
declarations (no unexpected axioms).
