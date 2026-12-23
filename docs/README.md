# Framework design documents

**The documentation for using the framework is on the docs site:
<https://docs.flowcatalyst.tech/framework/>** (source: the `flowcatalyst-docs` repository). It has one
page per capability with Go and Java side by side, the specifications, and the tutorials. Start there
to build an application.

This folder holds what the framework is built from and how its work is tracked:

- [`STATUS.md`](STATUS.md): what is built, in which language, and the known gaps. Kept up to date
  with every change to public API or behaviour.
- [`contracts/`](contracts/README.md): the specification of each capability, written before the code;
  the code is a port of the text.
- [`framework-plumbing.md`](framework-plumbing.md): the design rules and rulings.
- [`implementation-plan.md`](implementation-plan.md): milestones, order of work, platform work needed.
- [`go/`](go/design.md), [`rust/`](rust/design.md) and [`typescript/`](typescript/design.md): the
  design of each implementation. Rust and TypeScript are parked; the Rust usage notes are in
  [`rust/guide/`](rust/guide/index.md).
- [`../blood/`](../blood/README.md): an experimental port to Blood, on the branch `experiment/blood` only. Its README is all
  of its documentation; it is not on the docs site.
- [`ui/`](ui/u0.md): results of the shared UI package's build steps.
- History of the first applications built on the framework:
  [`migrating-the-ingest-control-plane.md`](migrating-the-ingest-control-plane.md),
  [`migrating-from-flowcatalyst-token.md`](migrating-from-flowcatalyst-token.md), and the other dated
  notes in this folder.
