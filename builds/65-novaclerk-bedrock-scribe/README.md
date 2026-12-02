# Build 65 — NovaClerk Scribe on Amazon Bedrock

`POST /api/scribe/drafts` with `{ caseId, observations }` → creates a **draft** progress note (situation / intervention / response / plan) marked `ai_assisted`.

- Requires a signed-in human with the `workspace.note.scribe` permission (clinician, supervisor, owner, administrator).
- The draft goes through the normal Build 61 flow: staff submit → a different supervisor approves. NovaClerk can never approve.
- The model is told to use only stated facts; missing sections come back as "Not documented — staff to complete." and are listed in `sectionsNeedingStaff`.
- Off-format model output is rejected, not saved. Errors never echo observations or model text.
- Enabled only when `NOVA_BEDROCK_MODEL_ID` and `AWS_REGION` are set; credentials come from the ECS task role.
