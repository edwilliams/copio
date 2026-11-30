# Copio Behavioral Specifications (Allium Pilot)

This directory contains [Allium](https://allium-lang.org) (v3) behavioral specifications for Copio's stateful protocols and core domain lifecycles.

## Scope

**Put in `specs/`:**
- Stateful protocols and multi-actor flows (e.g. Phone-to-Desktop Handoff, P2P Sync)
- Headless core domain lifecycles, transitions, and invariants (e.g. `ScanSession`, `DocRepository`, schema migrations)

**Keep out of `specs/`:**
- UI, Lit components, CSS, layout, and touch UX
- Image-processing math and heuristics (better covered by fixture tests)

## Reducing Other Documentation

When a domain has a `.allium` spec here, tickets, ADRs, and PR descriptions should reference `specs/<domain>.allium` for state machines, preconditions, and invariants rather than duplicating them in prose.

## Running Checks Locally

Install the `allium` CLI (`v3.7.2+`) from [`juxt/allium-tools` releases](https://github.com/juxt/allium-tools/releases) or via `cargo install allium-cli`, then run:

```bash
npm run check:specs
```

You can also derive structured test obligations from any spec:

```bash
allium plan specs/handoff-session.allium
```
