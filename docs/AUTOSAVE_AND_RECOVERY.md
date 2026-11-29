# Autosave and recovery

## Save lifecycle

Meaningful title/settings/wizard/editor changes update the controlled local document and immediately write a recoverable local snapshot. A trailing 800 ms debounce sends a validated complete draft, not one request per keystroke. Status is visible: Unsaved, Saving, Saved, Save Failed, or revision conflict. Saves are single-flight. New local edits made while a request is in flight remain local; only the accepted server revision/update timestamp is applied from that older response. Another debounced write then saves the newer edits.

A pending request keeps its UUID idempotency key and immutable body on network failure. Explicit Retry replays that same operation. If edits occurred since the failure, they are saved in a subsequent request after replay succeeds. A navigation Save and exit flushes all pending changes before leaving. Browser unload and in-app navigation warn if dirty. Browser back/forward is guarded. A same-user session return path restores the project after logout/login.

## Revision conflicts

Server writes lock the owner project row and compare `expectedRevision`. A stale tab receives 409 and stops autosaving. UI offers:

1. Use latest server version: discard that local draft and adopt the current revision.
2. Keep my draft on latest revision: explicitly rebase the local document onto the fetched current revision and autosave it with a new request key. This is an intentional whole-document replacement, not an automatic merge. A race after fetching still returns another conflict.

No silent force-write path exists. Revision history restoration is an optimistic mutation and creates a fresh revision. If a local edit occurs while restore is in flight, it is retained rather than replaced by the older response.

## Local recovery

Keys: `capdub:draft:v1:{userId}:{projectId}`. Data: schema version, matching user/project ids, timestamp, expected revision and validated text/settings/state. No password, session token, auth secret, file bytes, audio or video is stored. A server-authorized project load is required before a matching recovery entry is offered. A different authenticated user cannot see or apply another user's draft through the application. Same-browser administrators/devtools can still inspect local storage; local recovery is not encryption.

On reopening, a different valid local snapshot younger than seven days is offered explicitly; the user can recover or discard it. Recover preserves its original expected revision, so an old recovered draft must still pass concurrency control. Recovery entries are removed after successful save, explicit discard, or invalid/expired entry detection. Logout preserves recoverable entries for the same user. Storage denial/quota failure is visible and does not claim local durability; keep the tab open until a server save succeeds.

Temporary network failure does not replace the controlled draft with an error page. Save failure halts automatic retries and offers explicit Retry. Server load responses are generation-checked and cannot overwrite newer local changes. Switching projects/users unmounts the old draft controller; late replies cannot write into the next workspace.

## Retention

Database snapshots: latest 30 per project, pruned transactionally with each mutation. Activity and idempotency replay records are retained with the owner; no destructive purge was added. Proposed production policy: confirm legal/support requirements before introducing a scheduled activity/replay retention job. Do not prune replay records before the documented client retry horizon. Local entries are lazily expired after seven days when reopened; no background service scans other users' storage.

## Verification

Committed Playwright scenarios interrupt PUT saves, exercise Retry, toggle browser offline mode, reload/recover, edit competing tabs, explicitly keep a conflict draft, and hold an accepted response while typing newer text. Backend integration tests assert only one concurrent draft succeeds and the rejected request leaves current state intact.
