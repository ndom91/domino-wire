# Domino Wire docs

Read in numbered order. 001–005 are the architecture agreed before building (2026-10-10); 006 records what was actually built and why, and wins where they differ.

- `001-data-model.md`: domain and data model
- `002-infrastructure.md`: hosting, inference and operations; its production setup section is current
- `003-application-stack.md`: services, pipeline and libraries
- `004-frontend-platform.md`: web app, design system and API contracts
- `005-prototype-specification.md`: scope of the first prototype
- `006-implementation-notes.md`: decisions taken while building, kept current
- `007-mobile-app.md`: getting started on the Expo app: shared packages, auth, API access, dev setup
- `008-third-party-data-licensing.md`: sources used or considered for publisher assessments, and commercial-use review requirements
- `009-reader-product-roadmap.md`: agreed direction for Briefing, coverage comparison, source controls, and future reader features
- `010-match-classifier-research.md`: deferred matching-classifier proposal, production arrival-timing findings, evaluation plan and unresolved training-rights gate
- `011-small-model-match-benchmark.md`: completed small-model replacement and fallback benchmarks; quality, timing caveats and recommendation
- `012-mammoth-decision-evaluation.md`: completed hosted Mammoth evaluation; relationship-gate pilot recommendation, matching trade-offs and safety/cost limitations
- [013 — Drama 3 voice consistency](013-drama-3-voices.md) covers seed tests and the inference host changes needed for speaker references.
- `domino-design-handoff.zip`: the visual design handoff ("Signal × Index")

Current status, commands and configuration live in [`AGENTS.md`](../AGENTS.md).
