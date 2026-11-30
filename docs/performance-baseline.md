# Portal performance baseline

The provisional target is 128 MiB of steady-state memory per Node replica. Measurements below use a disposable environment on a shared Apple Silicon Docker host. They do not establish production limits.

| Probe | Observed |
| --- | --- |
| Chrome, separate production profiling bundle, first two results | React shell render 5.5 ms. First results render 1.5 ms. Used JS heap 12.49 MiB after render. |
| Chrome, twelve real Bento searches | Median React render 5.85 ms, maximum 42.2 ms. Input to results median 209 ms, maximum 350 ms, including the 180 ms debounce. Used JS heap 31.45 MiB after the sequence before forced GC. |
| Warm loopback API, 100 catalogue queries from four clients during two concurrent real downloads | p50 1.02 ms, p95 3.12 ms, maximum 28.76 ms. |
| macOS Node process, two concurrent downloads of 879,899,545 and 832,277,643 bytes | RSS 55.7 MiB before, 133.7 MiB peak, 133.6 MiB after a three-second pause. Peak sampled CPU 101% of one core. |
| macOS Node process, two Bento uploads plus named Vagrant install and update | RSS 87.8 MiB before and 240.8 MiB peak. Peak sampled CPU 98.9% of one core. |
| Disposable Linux Kubernetes, 8 MiB multipart fixture spanning three app pods | Node RSS 64.4–88.1 MiB after transfer. Highest cgroup current memory 122.6 MiB after transfer and lifetime peak 130.2 MiB. |

The browser instrumentation measured React render work and a coarse Chrome heap sample on a profile with extensions. Node RSS and CPU were sampled via `ps` every 250 ms. Linux memory came from `/proc/1/status` and cgroup counters. Linux lifetime peaks include startup. Background Docker activity may affect timing.

The small Kubernetes test fell within the provisional steady-state target at the sampled points. The large-file pilot exceeded 128 MiB during transfers and was still above it three seconds after the concurrent download probe. Keep peak memory separate from steady state and repeat sustained Linux transfer tests before setting a hard limit.

In disposable kind, the primary CloudNativePG pod was removed and the standby promoted. A subsequent hibernation stopped both PostgreSQL pods. All three app replicas continued to serve named Vagrant metadata and verified archive bytes. Catalogue search returned 503 during the complete database interruption and recovered after rehydration. No internal cluster node was stopped.
