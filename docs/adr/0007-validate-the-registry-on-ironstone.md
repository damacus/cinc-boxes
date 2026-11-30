---
status: accepted
---

# Validate the registry on Ironstone

Use `https://boxes.ironstone.casa` as the stable private endpoint for the Kubernetes pilot. Deploy it through home-ops Flux and app-template, with the internal Traefik gateway, CloudNativePG and dedicated artifact and database backup buckets on the existing RustFS service. This exercises real TLS, named Vagrant installs, version updates and multi-gigabyte transfers before public hosting.

Allow up to 400 GB for the local seed and leave room for multipart staging and promotion copies. Verify available capacity on the RustFS data mount before a bulk import.
