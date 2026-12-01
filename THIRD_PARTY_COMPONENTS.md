# Third-party components

Riverbed V2 depends on DSH 0.2.1-rc.3 SDK packages that are declared in package peer dependencies. The DSH desktop app and private user state are not included. Pinned tokenizer assets retain their own provenance and license files.

The Bailian overview adapter reads a key at runtime from configured environment variables or a DPAPI-sealed file in the user's V2 state directory. No key, sealed key, profile, or session archive is in this repository draft.
