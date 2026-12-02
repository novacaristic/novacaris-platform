# Build 67 — AWS HIPAA Deployment (EHR web app + NovaClerk + CareCall)

Status: deployable candidate. Verified locally against PostgreSQL 16 (132/132 pilot tests, real runtime smoke test).
**Not yet run in a real AWS account.** No PHI until every item in "Before real patients" is done.

## What the stack creates (`infra/novacaris-hipaa.yaml`)

| Need | AWS service | Notes |
|---|---|---|
| App | ECS Fargate behind an HTTPS Application Load Balancer | TLS 1.2+, port 80 only redirects to 443 |
| EHR records | RDS PostgreSQL 17, private subnets | Encrypted (KMS), TLS forced, 14-day backups, deletion protection, password in Secrets Manager |
| Documents/uploads | S3 | KMS-encrypted, public access blocked, HTTPS-only policy, versioned |
| Sign-in | Cognito managed login | Admin-created users only, **MFA required**, 4 role groups, tenant claim locked from user edits; the web app signs in with authorization code + PKCE |
| NovaClerk scribe | Bedrock (Claude) | App role can call Bedrock; nothing leaves the account |
| CareCall | Twilio webhooks → app | Signature-verified; auth token in Secrets Manager |
| Audit / threats / cost | CloudTrail (6-year retention), GuardDuty, monthly Budget email | |

Every service above is on AWS's HIPAA Eligible Services list. The AWS BAA must be accepted in **AWS Artifact** first.

Ports: 443 public (load balancer). 8080 only from the load balancer to the app. 5432 only from the app to the database — never the internet.

## Rough monthly cost (us-east-1, one app copy, low traffic)

Load balancer ~$18–25 · Fargate 0.5 vCPU/1 GB ~$18 · RDS db.t4g.micro + 20 GB ~$15 · KMS key $1 · GuardDuty/CloudTrail/logs/S3 a few dollars · Cognito free under 10,000 monthly users · Bedrock pay per note.
**About $60–80/month to start.** Multi-AZ database (recommended before multiple agencies) adds ~$15.

## Launch steps

1. **New AWS account** (dedicated, business email). Root: MFA on, then lock it away. Create an admin user with MFA for daily work.
2. **AWS Artifact → Agreements → accept the AWS BAA.** Download a copy for your records.
3. **Bedrock → Model access**: request access to the Anthropic Claude model you'll use. Note its model ID / inference profile ID.
4. **ACM**: request a certificate for `app.novacaris.com` (DNS validation in GoDaddy).
5. **CloudFormation → Create stack** with `infra/novacaris-hipaa.yaml`. Leave `AppImageUri` default and `DesiredCount` 0. Pick a unique `CognitoDomainPrefix` (e.g. `novacaris-login`).
6. **Build and push the image** to the `ImageRepositoryUri` output (from a computer with Docker):
   ```sh
   aws ecr get-login-password | docker login --username AWS --password-stdin <ImageRepositoryUri host>
   docker build --platform linux/amd64 -t <ImageRepositoryUri>:v1 .
   docker push <ImageRepositoryUri>:v1
   ```
7. **Update the stack**: `AppImageUri=<ImageRepositoryUri>:v1`, keep `DesiredCount` 0.
8. **Run migrations once** (one-off task, uses the subnets/security group in the `MigrationNetwork` output):
   ```sh
   aws ecs run-task --cluster <ClusterName> --launch-type FARGATE --task-definition <TaskDefinitionArn> \
     --network-configuration "awsvpcConfiguration={subnets=[<subnetA>,<subnetB>],securityGroups=[<sg>],assignPublicIp=ENABLED}" \
     --overrides '{"containerOverrides":[{"name":"runtime","command":["npm","run","migrate"]}]}'
   ```
   Check `/novacaris/runtime` logs for `migrations_complete`.
9. **Update the stack**: `DesiredCount=1`, `BedrockModelId=<id>`. Point `app.novacaris.com` (CNAME) at `LoadBalancerDns`. Check `https://app.novacaris.com/readyz` returns `ready`, then open `https://app.novacaris.com/` — that's the staff app (the old operations dashboard moved to `/ops`).
10. **Users**: in Cognito, create each staff user, set `custom:tenant_id` to their agency's UUID, add them to one group (`nova-clinicians`, `nova-supervisors`, `nova-owners`, `nova-administrators`). They set up an authenticator app at first sign-in.
11. **CareCall**: put the real Twilio auth token in the `TwilioSecretArn` secret, set `CareCallLinesJson` (e.g. `{"+14433009205":{"tenantId":"<uuid>","agencyName":"Absolut Caritas Homes"}}`), and in Twilio set the number's Voice webhook to `https://app.novacaris.com/webhooks/twilio/voice` (HTTP POST). Restart the service.
12. **Security Hub**: enable it in the console with the AWS Foundational Security Best Practices standard and fix anything it flags.

## Before real patients (gaps — do not skip)

- **Twilio BAA**: Twilio signs a BAA only on Security or Enterprise Edition. Until then, CareCall may only be used for non-patient calls. Voicemail audio stays in Twilio.
- **Bedrock model**: confirm the chosen model is available in your region and test the scribe with fake data.
- **Tenant claim**: confirm in a real sign-in that the access token carries `custom:tenant_id` (pre-token-generation V2 needs the Essentials plan, set in the template).
- **Least-privilege database user**: the app currently connects as the RDS admin user. Create a separate runtime role with only the grants it needs before go-live.
- **Front end**: the staff web app (Builds 68–69) covers sign-in, clients, S.I.R.P. notes, NovaClerk, supervisor review, the CareCall log and billing with 837P claim files. Face sheet, treatment plans, medications/MAR, incidents and scheduling from the prototype are not built yet.
- **Billing**: send 837P **test** files through your clearinghouse until they pass before switching to Production.
- **Independent security review / pen test**, your HIPAA risk assessment, and customer BAAs with each agency.
- Not yet built: treatment plans, medications, assessments, billing (designed in builds 05/06 SQL; not yet running code).
