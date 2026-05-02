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
- **High disk I/O on the `.sidekick/` directory** → raise `metricsPersistIntervalMs` (e.g. 15000). Trade-off: a daemon crash loses up to that interval's worth of metrics.

## Local Override

```yaml
# .sidekick/transcript.local.yaml
watchDebounceMs: 50
metricsPersistIntervalMs: 10000
```

## Where Sidekick Reads From

Transcripts live under `~/.claude/projects/<encoded-project-path>/<sessionId>.jsonl`. Sidekick does NOT modify these files — it only tails them. See `docs/design/` for transcript pipeline architecture (UI path via `transcript-api.ts` vs. LLM/daemon path via `transcript-normalizer.ts`).
