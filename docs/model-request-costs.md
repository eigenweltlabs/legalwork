# What LegalWork AI requests cost, by kind

The engine plugin `legalwork.costs` (`apps/server/src/opencode-plugins/legalwork-costs.ts`) watches every request to the Eigenwelt gateway. It records the request on this device and tags it for the gateway. It never records or sends messages, model output, credentials or ids.

The engine names each request's kind:

| Kind | Request |
|---|---|
| `primary` | A chat turn |
| `title` | A chat's title |
| `compaction` | A compaction summary |
| `generate` | A follow-up suggestion in the message box. Internal one-off generations, such as timesheet wording, run in their own sessions and are also `generate`. |

## On one device

Each request is one line in `<runtime storage>/gateway-costs/<sha256 of session id>.requests.jsonl` (`apps/server/src/gateway-cost-store.ts`), with `kind`, tokens and the gateway's cost in EUR (`costEur`). On macOS the installed app's runtime storage is `~/.config/legalwork`; a dev profile keeps it under `<profile>/userdata/legalwork-dev-data/xdg/config/legalwork`. Sum `costEur` by `kind` to see what suggestions, titles and compaction cost on that device.

## For every firm

The plugin adds `x-litellm-tags: legalwork-kind-<kind>` to the request, after any tags already there. LiteLLM stores request tags with the request's row in `LiteLLM_SpendLogs` (`request_tags`). The gateway does no tag-based routing, so the tag changes nothing else. LegalWork versions before this one send no tag.

Total spend per kind across the gateway: `GET /spend/tags?start_date=YYYY-MM-DD&end_date=YYYY-MM-DD` with the gateway's master key.

Per firm, in the gateway's database:

```sql
SELECT team_id, tag, COUNT(*) AS requests, SUM(spend) AS spend
FROM "LiteLLM_SpendLogs", jsonb_array_elements_text(request_tags) AS tag
WHERE tag LIKE 'legalwork-kind-%' AND status IS DISTINCT FROM 'failure'
  AND "startTime" >= now() - interval '30 days'
GROUP BY team_id, tag
ORDER BY team_id, spend DESC;
```

A client sets its own tags, so they serve analysis only, never billing or authorization.
