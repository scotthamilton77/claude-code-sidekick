# Transcript Configuration Reference

**Default file:** `assets/sidekick/defaults/transcript.defaults.yaml`
**Override locations:** `~/.sidekick/transcript.yaml` or `.sidekick/transcript.yaml`

Sidekick watches Claude Code's transcript files (JSONL) to drive session summaries, persona selection, statusline metrics, and reminder triggers. These two settings tune the watch loop.

## Settings

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `watchDebounceMs` | number | 100 | Debounce window (ms) for transcript file-watch events. Prevents excessive processing during rapid edits. Lower = more responsive, higher = less CPU |
| `metricsPersistIntervalMs` | number | 5000 | Interval (ms) between metrics persistence writes. Lower = more frequent disk writes (more I/O), higher = potential data loss if the daemon crashes between writes |

## Tuning

- **Sluggish summaries / statusline updates** → lower `watchDebounceMs` (e.g. 50). The watcher will react faster but spend more CPU on rapid bursts.
- **High disk I/O on the per-project state directory** (`~/.sidekick/projects/<encoded-id>/`) → raise `metricsPersistIntervalMs` (e.g. 15000). Trade-off: a daemon crash loses up to that interval's worth of metrics.

## Local Override

```yaml
# .sidekick/transcript.local.yaml
watchDebounceMs: 50
metricsPersistIntervalMs: 10000
```

## Where Sidekick Reads From

Sidekick tails Claude Code's session transcript files (JSONL); it does **not** modify them. The transcript path is provided to the daemon by Claude Code's hook events. The UI server resolves more than one on-disk layout (a per-session directory containing `<sessionId>.jsonl`, plus a bare-file fallback) — so don't hard-code a path; let the resolver figure it out.

See `docs/design/` for transcript pipeline architecture (UI path via `transcript-api.ts` vs. LLM/daemon path via `transcript-normalizer.ts`).
