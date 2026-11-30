---
status: accepted
---

# Use PostgreSQL for registry state

Store namespaces and maintainer grants, the catalogue, Release state and Upload sessions in PostgreSQL. Transactions and uniqueness constraints protect identity and publication when requests arrive at different replicas. The catalogue API performs search, sorting and pagination in PostgreSQL, and provider and architecture filters must match the same Variant.

Run three interchangeable Node replicas and a two-instance CloudNativePG cluster with required synchronous commits. Accepted writes survive a primary failover, and writes may pause while a standby is unavailable. Treat 128 MiB per Node replica as a provisional steady-state target and measure large-transfer peaks separately. Exercise failover in disposable Kubernetes before operating on shared infrastructure.
