# IAM policy for the `conjunctionfinder` deploy user

## Current state (as found, 2026-09-13)

- IAM user `conjunctionfinder` (arn:aws:iam::306547334964:user/conjunctionfinder)
  has the AWS-managed `AdministratorAccess` policy attached directly. No
  inline policies, no groups.
- The account/region (`306547334964` / `ca-central-1`) is already bootstrapped
  for CDK under the default qualifier `hnb659fds` (bootstrap template v32).
- The stack `AstrologyConjunctionFinder` is already deployed via
  `deploy.sh` (which just runs `npm install`, `npm run build`, and
  `cdk deploy` twice).

## What `cdk deploy` / `cdk destroy` / `cdk diff` actually need from the caller

CDK's bootstrap model does almost all the real work through roles it
creates, not through the calling identity's own permissions:

- `cdk-hnb659fds-deploy-role-*` — assumed to create/update/delete the
  CloudFormation stack itself (it in turn passes the separately-scoped
  `cdk-hnb659fds-cfn-exec-role-*` to CloudFormation, which actually creates
  resources).
- `cdk-hnb659fds-file-publishing-role-*` — assumed to upload the frontend
  build / Lambda zip assets to the bootstrap S3 asset bucket.
- `cdk-hnb659fds-image-publishing-role-*` — assumed to push the backend
  Docker image to the bootstrap ECR asset repo.
- `cdk-hnb659fds-lookup-role-*` — assumed for any CDK context lookups
  (this app doesn't currently need any — no VPC/AZ/hosted-zone lookups by
  ARN reference — but kept for forward compatibility; it's read-only).

So the calling IAM user itself only needs `sts:AssumeRole` into those four
role ARNs, plus a couple of harmless read-only calls (`GetCallerIdentity`,
checking the bootstrap version SSM parameter, and describing this specific
stack for status/diff output). That's what `conjunctionfinder-policy.json`
in this directory grants — nothing else.

## Explicitly NOT covered by this policy

- **`cdk bootstrap` itself** (initial bootstrap, re-bootstrap, or bootstrap
  version upgrades). Bootstrapping is a chicken-and-egg operation that needs
  broad permissions to create the bootstrap roles/bucket/ECR repo in the
  first place — do that as a one-off with a temporarily elevated credential,
  not with this locked-down user.
- Any AWS console/CLI access outside this one project's roles/resources
  (other S3 buckets, EC2, other IAM, billing, etc.) — deliberately excluded.
- Direct manipulation of the deployed resources (e.g. `aws s3 rm` on the
  frontend bucket, `aws lambda invoke`, reading CloudWatch Logs). If you
  want ongoing read-only troubleshooting access (tail logs, check metrics)
  from this same user, that would be an additional, separately-reviewed
  statement — not included here since it's not required for build/deploy.

## Separate risk this policy does NOT fix

The bootstrap's `cdk-hnb659fds-cfn-exec-role-*` (the role CloudFormation
itself assumes to actually create resources) currently has `AdministratorAccess`
attached — this is CDK's own insecure default, set at bootstrap time, not
by this project. Locking down the `conjunctionfinder` user does not change
this: anything added to the CDK stack code could still deploy with full
admin rights, because the execution role trusts the stack's own
CloudFormation template with no resource-type restriction. Fixing that
requires re-bootstrapping with a custom `--cloudformation-execution-policies`
(scoped to just the services this stack actually uses: s3, lambda,
apigatewayv2 (via the apigateway namespace), cloudfront, cognito, rum,
route53, logs, cloudwatch, iam:*Role* for the roles this stack itself
creates). Flagging this for a separate decision — happy to draft that policy
too if you want to go further.

## Applying this later (after your review — not done yet)

```bash
# 1. Create the managed policy in AWS (safe: creates an unattached policy object)
aws iam create-policy \
  --profile conjunctionfinder \
  --policy-name ConjunctionFinderCDKDeploy \
  --policy-document file://conjunctionfinder-policy.json

# 2. Once you're happy, attach it to the user and detach AdministratorAccess:
aws iam attach-user-policy --profile conjunctionfinder \
  --user-name conjunctionfinder \
  --policy-arn arn:aws:iam::306547334964:policy/ConjunctionFinderCDKDeploy

aws iam detach-user-policy --profile conjunctionfinder \
  --user-name conjunctionfinder \
  --policy-arn arn:aws:iam::aws:policy/AdministratorAccess
```

Test with a real `cdk diff` / `cdk deploy --require-approval never` run
before removing `AdministratorAccess` for good, in case something in this
app's specific setup does hit a permission this policy doesn't grant.
