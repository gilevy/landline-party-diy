# Flow fork client

Shapes taken from PR #73, merged to main as squash `aca05464ea5d88cac8386fa9748946530e8f4957` (final head `37cde368e931dd8e6ddbddcc5987c33aa9ba930c`). That merge includes the fork contract from `9ea2274ff3b0f69f0479761fe48ff83f97aece3b`, `POST /v0/kits/:kitId/flow/new`, and the `flow_too_large` `part` field. #73 is merged. Its Worker code is on `main`, and this branch does not change it. The contract text is `worker/docs/CONTRACT-v0.2.md`, section "Per-phone flow".

#73 does not add a file under `shared/`. Nothing in `dashboard/shared` was mirrored from it. The dashboard types for these calls live in `dashboard/dashboard/src/port/types.ts` and `dashboard/dashboard/live/flow-fork.ts`.

Auth matches `POST /v0/kits/:kitId/flow`: the operator session cookie, the page's Origin, and `x-yy-request: 1`. The live adapter sends those on every POST through `WorkerHttpAdapter.call`. A miss is 401 `unauthorized`.

Every response body includes `contractVersion` and `contractRevision`. The requests do not.

`GET /v0/dashboard` may include `flowFork: true`. That flag is the only signal that the fork route, `POST /v0/kits/:kitId/flow/new`, and `POST /v0/flows/:flowId/delete` exist. There is no separate flag. The snapshot stores it as `flowFork`. Absent or false, Just this phone shows "Giving this phone its own copy isn't available on this server yet. Nothing was changed." and does not fetch. Copy from… and New flow are hidden, that same sentence is shown, and `newPhoneFlow` does not fetch. Delete is hidden for the same reason, and `deleteFlow` does not fetch.

The phone list name is `KitRow.flowId` resolved to the applied flow's `name`. A phone with no assignment is listed with no flow. Its page offers household flows (assign) only. New flow and Copy from… are hidden.

## `POST /v0/kits/:kitId/flow/fork`

Just this phone, when another phone shares the flow. All phones, and a phone that is already alone, use `POST /v0/flows/:flowId/apply` `{ revision }` for drafts. Copy from… and New flow use `/flow/new`, not this route. Paste still assigns the same shared flow and does not copy.

Request. `sourceDraftRevision` is sent whenever the source has an unapplied revision newer than `baseRevision`, including a hidden restated copy that has no step draft. It is that newest revision.

```json
{
  "sourceFlowId": "flow_agent_first_desk",
  "baseRevision": 1,
  "sourceDraftRevision": 2,
  "definition": {
    "schemaVersion": "v0",
    "flowId": "flow_agent_first_desk",
    "name": "Hallway",
    "revision": 1,
    "entryStepId": "agent_entry",
    "steps": []
  }
}
```

`baseRevision` is an integer ≥ 1. `sourceDraftRevision`, when sent, is an integer ≥ `baseRevision`. `definition` is the editor's current draft: the newest shared draft, including a pending rename and every other step's saved edit, plus this phone's unsaved editor text. It is not rebuilt from the applied revision plus the prompt and label edits. With no draft, it is the applied revision. The Worker stores the validated definition and replaces its `flowId` and `revision`.

The body cap is `FLOW_BODY_MAX`, the same cap as `POST /v0/flows`: 262,144 bytes. One byte more is 400 `invalid_message` with no `flowErrors`. A stored copy larger than `FLOW_DEFINITION_MAX`, 261,888 bytes, is 400 `flow_too_large` and nothing is written. The screen says the flow is too large to copy, saved drafts included, and to shorten it. On Just this phone, including from the editor, the typed edits stay. A definition that fails validation is 400 `invalid_message` with `flowErrors` (the codes, deduplicated). The screen names a step when an error object includes one. Nothing is written.

The write runs only when this phone is still on `sourceFlowId`, at least one other phone is on it, the latest applied revision is `baseRevision`, and the newest revision is `sourceDraftRevision` or, when that field is omitted, `baseRevision`.

Success `201`:

```json
{
  "contractVersion": "v0.2",
  "contractRevision": 7,
  "flowId": "flow_<16 hex>",
  "revision": 1,
  "kitId": "kit_<id>",
  "sharedDraftDiscarded": false
}
```

`sharedDraftDiscarded` is true when unapplied revisions of the shared flow were deleted, and false when there was no pending draft. A missing value is false. The toast is "<Phone> now has its own flow." When the flag is true and the screen could show a draft that differed from the applied revision, it adds "Draft changes to the shared flow moved to <Phone>." A placeholder that only restates the applied revision does not add that sentence. The screen reloads the shared drafts after the fork.

The new row is revision 1 and applied. It stores only the posted `definition`. A shared draft field that `definition` leaves out is deleted with the other unapplied revisions. Only this phone moves. When `sourceDraftRevision` is greater than `baseRevision`, the same batch deletes the source's unapplied revisions from `baseRevision + 1` through `sourceDraftRevision`. That draft moves to this phone only to the extent it was posted. It is not merged back. If the delete removes any revisions, the batch inserts one unapplied copy of the applied revision at `sourceDraftRevision + 1`. Revision numbers are never reused. The next save on that flow is `sourceDraftRevision + 2`. A prompt save that names a deleted number is 409 `revision_conflict`. Applying a deleted number is 404 `not_found`. Both say to reload. A prompt-save `revision_conflict` says "The drafts changed on the Worker. Nothing was saved. Reload to see the drafts." That covers a deleted revision and a draft saved in another tab.

A 400 `flow_too_large` may include `part: "shared"`. That means the restated shared copy is too large, not this phone's definition. Just this phone, on the flow page and in the editor, keeps "Who gets these changes?" open and says "The shared flow is too large to split. Shorten it first. Nothing was changed." Just stays off until that dialog closes, so the same definition is not sent again. When `part` is missing, the screen keeps the copy about this phone's definition, saved drafts included. Typed edits stay on screen in both cases. Nothing is written.

Errors, with nothing written:

| Status | `error` | When |
| --- | --- | --- |
| 400 | `invalid_message` | Bad body, or body over 262,144 bytes (no `flowErrors`). The posted definition's own validation failure also uses this code, with `flowErrors`. |
| 400 | `flow_too_large` | The stored copy would be over 261,888 bytes. `part: "shared"` means the restated shared copy is over the limit, measured with `revision` set to 0, as `POST /v0/flows` measures. Without `part`, it is this phone's definition. Nothing is written. |
| 401 | `unauthorized` | No session, wrong Origin, or missing `x-yy-request`. |
| 404 | `not_found` | Unknown phone. The reload drops it, and the page says the phone is not in this household. |
| 409 | `not_shared` | This phone is the only one on `sourceFlowId`. The screen re-reads who shares the flow and rebuilds the dialog from that list. Just this phone does not send that fork again. When the phone is now alone and there is something to apply, the dialog offers one control, Save and apply to the phone or Apply to the phone, and the reason may say to apply it. Unsaved edits stay in the form. When there is nothing to apply, the dialog closes and the reason does not say to apply. On the flow page the plain Apply dialog opens when a draft can be published. |
| 409 | `fork_conflict` | The phone is on a different flow, the latest applied revision is not `baseRevision`, the newest revision is not `sourceDraftRevision`, or another fork of this phone won. |

`fork_conflict` carries `currentFlowId` (the phone's assignment now, or null; a race loser gets the winner's new flow id), `currentRevision` (the source's latest applied revision, or null), and `currentDraftRevision` (the source's `MAX(revision)`, or null).

The screen says "This phone is on another flow now." when `currentFlowId` is a different flow, "The flow was applied again." when the applied revision moved, and otherwise "A draft changed. Reload to see the drafts." A draft-lock mismatch does not always offer another try. If `currentDraftRevision` is newer than the draft the screen showed, the screen reloads, shows that draft, and does not offer another try until it has been reviewed. A retry is offered only for the revision already shown. The editor locks to the draft revision it showed. If a fresh read's head differs, it reloads the drafts and asks again. It does not send the fresh lock with the old definition.

Before Apply or Just this phone, the screen re-reads who shares the flow and the draft head, without moving the draft revision it will publish. If the phones changed, it asks again and does not write. The next choice in that dialog uses the list just read. If the newest draft differs from the one that was shown, it stops and asks for a reload. It does not publish that unseen draft.

Just this phone's subline says the other phones keep the applied version. When no other phone is on the flow, it says this phone is the only one. When a draft the screen can show is waiting, it also says draft changes move to this phone. An unreadable draft, one the screen cannot show, is refused with the same words as Apply, and nothing is forked.

## `POST /v0/kits/:kitId/flow/new`

Copy from… and New flow. One request. It does not call create, apply, or assign, and it does not fork. The flow the phone is on now is not revised. Its drafts stay, whether or not another phone still uses it, and the same call works for a phone that shares and a phone that is already alone. A phone with an unapplied draft can still take a new flow.

Request:

```json
{
  "expectedFlowId": "flow_agent_first_desk",
  "definition": {
    "schemaVersion": "v0",
    "flowId": "flow_agent_first_desk",
    "name": "Hallway copy",
    "revision": 1,
    "entryStepId": "agent_entry",
    "steps": []
  }
}
```

`expectedFlowId` is the flow the phone is on now. `definition` is checked strictly, with the same rules and the same body cap as `POST /v0/flows`, before the phone is looked up. A new flow has no saved prompt, so `definition.flowId` is not read. The client does not read it either. Saved-prompt carry-over does not apply. Copy from… and New flow post a definition that is complete on its own. Every step label is inline, and every agent step carries its prompt text. The text already on the step is kept. A step with none gets the prompt document's text. Nothing in the body depends on the source flow's saved prompts. The seeded starter is `flow_agent_first_desk` when that flow is present. Otherwise New flow starts from the flow most phones use. Add a phone still uses the most-used flow. The dial-target confirmation stays in front of this call.

The body cap is the same as `POST /v0/flows`. A non-object body, an unknown key, a missing or malformed `expectedFlowId`, or a body over 262,144 bytes is 400 `invalid_message` with no `flowErrors`. A definition that fails validation is 400 `invalid_message` with `flowErrors`. When those codes include `invalid_prompt_text`, `stepIds` names each agent step whose prompt text failed. The ids are the only extra field. The prompt text and the refused character are not in the reply. The screen names the step by its label, or "Agent step N" when it has none, and links to that step when a phone page has it. The sentence names the reason the client can see in the posted prompt: a character that isn't allowed, a prompt that is too long, or an empty prompt. It says to open the step when a phone uses that flow. When no phone does, it says "Choose another flow." instead of "Open it…". When `stepIds` is absent, the screen keeps "This flow doesn't pass today's checks. Open it, fix it, and try again." A stored definition over 261,888 bytes is 400 `flow_too_large` with no `flowErrors`, and the screen uses the too-large copy. Nothing is written. Fork still maps `flowErrors` on its own route.

Success `201`: `{ flowId, revision: 1, kitId }`. The new row is revision 1 and applied. Only this phone moves. The toast is "<Phone> now has its own flow." It does not say a shared draft was moved, because this route does not touch one.

| Status | `error` | When |
| --- | --- | --- |
| 400 | `invalid_message` | Bad body or a body over 262,144 bytes has no `flowErrors`. A definition that fails validation includes `flowErrors`. When those codes include `invalid_prompt_text`, `stepIds` names the steps. The screen names them and does not show the character or the prompt text. When `stepIds` is absent, the screen uses the generic checks sentence. Nothing is written. |
| 400 | `flow_too_large` | The stored definition is over 261,888 bytes. No `flowErrors`. Nothing is written. |
| 401 | `unauthorized` | No session, wrong Origin, or missing `x-yy-request`. |
| 404 | `not_found` | Unknown phone. The screen reloads and says that phone is gone. The note stays inside the open confirm dialog. |
| 409 | `fork_conflict` | This phone is not on `expectedFlowId`, including when another request moved it first, or the phone has no assignment. The body carries `currentFlowId` only. It does not include `currentRevision` or `currentDraftRevision`. Nothing is written. |

When `currentFlowId` equals the `expectedFlowId` that was sent, the phone was not moved. The live adapter sends that same request once more and shows no conflict if it succeeds. A second conflict the same way means no flow id could be minted and nothing changed. The screen says "Couldn't make a new flow. Nothing was changed. Try again." It does not treat that as a reload conflict. A different `currentFlowId`, or null, is not retried. Both reload. Null says "This phone has no flow now. Reload to see the phones." Any other id says the phone is on another flow now. The note stays inside the open confirm dialog. This path does not offer the flow page's Apply link.

## `POST /v0/kits`

Request is unchanged: `{ displayName, groupId, flowId, adultsOnly? }`. `flowId` is the starter.

Success `201` is the same shape. `kit.flowId` is the new phone's own flow id, revision 1, not the starter. The copy keeps the starter's name. No other phone is assigned to it.

A starter that no longer passes today's checks is 400 `invalid_message` with `flowErrors`, and no phone is added. A since-banned character in the starter's applied prompt, such as U+3164, is that 400 instead of 201. When the codes include `invalid_prompt_text`, `stepIds` names each agent step. The screen names the step and does not show the character or the prompt. The sentence names a character, a prompt that is too long, or an empty prompt, from the starter's applied text. The Open link stays on that starter, and choosing another flow clears it. When no phone uses the starter, the sentence says "Choose another flow." When `stepIds` is absent, the screen says "That starter no longer passes today's checks (codes). Choose another. No phone was added." A starter whose stored copy, with a 21-character flow id and revision 1, is over 261,888 bytes is 400 `flow_too_large`, and no phone is added. The screen says "That starter is too large to use. Choose another." Other refusals are unchanged: 400 `invalid_kit_name`, `emergency_name_refused`; 404 `not_found` with `missing` `group` or `flow`; 409 `kit_name_taken`, `group_full`, `kit_limit`, `conflict`.

The live adapter sends one `POST /v0/kits` and uses the returned `kit.flowId`. It does not fork afterward.

## `POST /v0/kits/:kitId/flow`

Assigns the same shared flow. It does not copy. The statement requires the flow to have an applied revision. If that changes nothing, the reply is 404 `not_found` and the assignment is unchanged. The screen says "That flow was deleted. Reload." and reloads.

## `POST /v0/flows/:flowId/delete`

No fields. `flowFork: true` is what says this route exists. Offered only when that flag is true, and not for the seeded starter `flow_agent_first_desk`. Absent or false, Delete is hidden and the dashboard does not call.

Success `200`:

```json
{ "contractVersion": "v0.2", "contractRevision": 7, "flowId": "flow_<id>", "deleted": true }
```

| Status | `error` | When |
| --- | --- | --- |
| 401 | `unauthorized` | Same session, Origin, and request-header checks. |
| 404 | `not_found` | No such flow. |
| 409 | `flow_in_use` | Any phone is assigned to it. `phoneCount` is how many. Nothing is deleted. |

The screen does not offer Delete for a flow a phone uses, or for the seeded starter. If a 409 still arrives, it shows "This flow is still used by N phones. Nothing was deleted."

## Sample

`SamplePreviewAdapter` reports `flowFork: true`. `forkFlow` returns `not_found` for an unknown phone, `not_shared` when the phone is alone, and `fork_conflict` with `currentFlowId`, `currentRevision`, and `currentDraftRevision` when the assignment, applied revision, or draft lock does not match. A matching fork writes revision 1 for this phone only and, when `sourceDraftRevision` is newer than the applied revision, deletes every unapplied draft on that flow. `sharedDraftDiscarded` is true only then. A placeholder of the applied revision is stored at `sourceDraftRevision + 1`, and the next save is `sourceDraftRevision + 2`. A prompt save that names a deleted revision is refused and says to reload. `newPhoneFlow` writes revision 1 for this phone only and does not change the flow it leaves. An unknown phone is `not_found`. A phone that is no longer on `expectedFlowId` is `fork_conflict` with `currentFlowId`. `deleteFlow` returns `flow_in_use` and `phoneCount` while any phone uses the flow. `createKit` copies the starter's applied revision, keeps the starter's name, and assigns only the new phone.
