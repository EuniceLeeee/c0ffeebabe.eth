# PSM edge-only live path

```bash
mkdir -p /tmp/psm-out
node 00-psm-input.mjs /tmp/job-24710788.json /tmp/psm-out
node 01-psm-frames.mjs /tmp/psm-out/psm-transactions.ndjson /tmp/psm-out
node 02-psm-edge.mjs /tmp/psm-out/psm-frames.ndjson /tmp/psm-out
```
