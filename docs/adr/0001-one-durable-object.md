# One Durable Object owns the cache and the upstream budget

All lookups, from every visitor and region, go through a single Durable Object instance.

The HenrikDev key has one small requests-per-minute limit for the whole site. Only a single owner can count it exactly, merge identical lookups in flight and remember a `429` backoff. The price is that every page waits on one instance in one location, so throughput and latency are bounded by it. For a small site the upstream limit is reached long before that. Splitting it later means dividing the budget between instances and giving up the shared cache.
