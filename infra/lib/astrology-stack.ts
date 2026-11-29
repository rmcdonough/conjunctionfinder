import * as cdk from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as apigwv2Integrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as route53Targets from 'aws-cdk-lib/aws-route53-targets';
import * as rum from 'aws-cdk-lib/aws-rum';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import { Construct } from 'constructs';
import * as path from 'path';

export interface AstrologyStackProps extends cdk.StackProps {
  /**
   * Custom domain to serve the site on, e.g. "conjunctionfinder.ca".
   * Optional — omit (along with hostedZoneId/certificateArn) to keep the
   * default behavior: CloudFront issues its own *.cloudfront.net name with
   * a free default certificate. All three of domainName/hostedZoneId/
   * certificateArn must be set together to enable the custom domain; this
   * keeps the stack deployable as-is in a fresh account with no Route 53
   * zone or ACM cert of its own yet.
   */
  readonly domainName?: string;
  /** Route 53 hosted zone ID that owns domainName. */
  readonly hostedZoneId?: string;
  /**
   * ACM certificate ARN covering domainName. CloudFront requires this
   * certificate to live in us-east-1 specifically, regardless of which
   * region the stack itself deploys to — this is a plain ARN reference,
   * not a resource CDK creates, so the cross-region mismatch is fine.
   */
  readonly certificateArn?: string;
}

export class AstrologyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: AstrologyStackProps) {
    super(scope, id, props);

    const { domainName, hostedZoneId, certificateArn } = props ?? {};
    const useCustomDomain = Boolean(domainName && hostedZoneId && certificateArn);
    if (Boolean(domainName || hostedZoneId || certificateArn) && !useCustomDomain) {
      throw new Error(
        'domainName, hostedZoneId and certificateArn must all be set together (or all omitted).',
      );
    }

    // Central bucket for every access log this stack produces (S3, its own
    // server access logs; CloudFront's standard logs) — one place to look,
    // one lifecycle policy, no per-service log bucket sprawl. Prefixed
    // per-source below so they can still be told apart / queried separately.
    const accessLogsBucket = new s3.Bucket(this, 'AccessLogsBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      removalPolicy: cdk.RemovalPolicy.DESTROY, // demo project — no retention need
      autoDeleteObjects: true,
      enforceSSL: true,
      // CloudFront's standard logging delivers via legacy ACL-based grants,
      // which require Object Ownership other than the (otherwise
      // recommended) bucket-owner-enforced default. S3-to-S3 server access
      // logging is unaffected either way — it uses a bucket-policy grant
      // that the CDK L2 (serverAccessLogsBucket below) sets up itself.
      objectOwnership: s3.ObjectOwnership.OBJECT_WRITER,
      lifecycleRules: [{ expiration: cdk.Duration.days(90) }],
    });

    const siteBucket = new s3.Bucket(this, 'FrontendBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      removalPolicy: cdk.RemovalPolicy.DESTROY, // demo project — no retention need
      autoDeleteObjects: true,
      enforceSSL: true,
      serverAccessLogsBucket: accessLogsBucket,
      serverAccessLogsPrefix: 's3-access-logs/frontend-bucket/',
    });

    const backendFn = new lambda.DockerImageFunction(this, 'BackendFunction', {
      code: lambda.DockerImageCode.fromImageAsset(
        path.join(__dirname, '..', '..', 'backend'),
      ),
      memorySize: 1024,
      timeout: cdk.Duration.seconds(30),
      architecture: lambda.Architecture.X86_64,
      // AWS X-Ray active tracing. CDK auto-attaches the AWSXRayDaemonWriteAccess
      // policy this needs to the function's execution role. NOTE: API Gateway
      // HTTP API (used below, apigwv2.HttpApi) has no X-Ray support at the
      // platform level — only REST API (v1) does; this is a hard AWS
      // limitation, not a CDK gap (confirmed via AWS's own X-Ray docs and
      // closed CDK issue #25467). So this trace only starts at the Lambda —
      // API Gateway itself will not appear as its own X-Ray segment.
      tracing: lambda.Tracing.ACTIVE,
      environment: {
        // Placeholder; replaced with the real CloudFront domain once the
        // distribution exists (later task). Keeps local synth/diff runnable
        // before that resource is defined.
        ALLOWED_ORIGINS: 'http://localhost:5173,http://127.0.0.1:5173',
        GEOCODER_USER_AGENT: 'astrology-conjunction-finder/1.0',
      },
      logRetention: logs.RetentionDays.TWO_WEEKS,
      // Lambda's own Advanced Logging Controls: JSON wraps every line the
      // app writes via the stdlib `logging` module (see
      // backend/app/logging_config.py) into structured
      // {timestamp, level, message, requestId, ...} CloudWatch records —
      // no app-side JSON encoding needed. applicationLogLevelV2 governs
      // which of *our* log calls (INFO and up) get through; systemLogLevelV2
      // governs the separate platform START/END/REPORT lines (left at INFO,
      // their only useful level).
      loggingFormat: lambda.LoggingFormat.JSON,
      applicationLogLevelV2: lambda.ApplicationLogLevel.INFO,
      systemLogLevelV2: lambda.SystemLogLevel.INFO,
    });

    const httpApi = new apigwv2.HttpApi(this, 'BackendApi', {
      defaultIntegration: new apigwv2Integrations.HttpLambdaIntegration(
        'BackendIntegration',
        backendFn,
      ),
    });

    // Access logging isn't exposed on HttpApiProps/HttpStageOptions in a way
    // that reaches the auto-created $default stage, so set it via the L1
    // escape hatch on that existing stage rather than building a second
    // HttpStage with the same physical stage name (which CloudFormation
    // rejects as a duplicate — confirmed via a real failed deploy attempt).
    const apiAccessLogGroup = new logs.LogGroup(this, 'ApiAccessLogGroup', {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const defaultStage = httpApi.defaultStage!.node.defaultChild as apigwv2.CfnStage;
    defaultStage.accessLogSettings = {
      destinationArn: apiAccessLogGroup.logGroupArn,
      // JSON (not the apigwv2 default CLF string) so it can be queried the
      // same way as the Lambda's own structured logs. $context fields per
      // https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-logging-variables.html
      format: JSON.stringify({
        requestId: '$context.requestId',
        requestTime: '$context.requestTime',
        httpMethod: '$context.httpMethod',
        path: '$context.path',
        routeKey: '$context.routeKey',
        status: '$context.status',
        responseLatencyMs: '$context.responseLatency',
        integrationLatencyMs: '$context.integrationLatency',
        integrationStatus: '$context.integrationStatus',
        sourceIp: '$context.identity.sourceIp',
        userAgent: '$context.identity.userAgent',
        errorMessage: '$context.error.message',
      }),
    };

    // Default-route throttle, applied to every route on this stage (every
    // method under /api/*, including the ones that proxy a free-text place
    // name to Nominatim for geocoding — see backend/app/location.py). Two of
    // those routes have no auth and no per-caller key, so an unthrottled API
    // forwards an abusive client's volume straight through to Nominatim
    // under this app's fixed GEOCODER_USER_AGENT, risking that user agent
    // getting rate-limited/banned upstream for every legitimate caller too,
    // not just this one Lambda getting hammered. 10 req/s steady-state with
    // a burst of 20 comfortably covers normal browsing (the frontend fires
    // at most a couple of concurrent requests per search) while still
    // capping sustained abuse; these are deliberately far below the
    // account-level API Gateway default throttle (10000 rps / 5000 burst),
    // which is sized for many tenants, not this one low-traffic project.
    defaultStage.defaultRouteSettings = {
      throttlingRateLimit: 10,
      throttlingBurstLimit: 20,
    };

    // HttpApi's generated domain, without the scheme — HttpOrigin wants a
    // bare hostname. apiEndpoint looks like "https://abc123.execute-api.
    // ca-central-1.amazonaws.com"; defaultStage exists automatically (HttpApi
    // creates one unless createDefaultStage: false is passed, which it wasn't).
    const apiDomain = cdk.Fn.select(2, cdk.Fn.split('/', httpApi.apiEndpoint));

    const distribution = new cloudfront.Distribution(this, 'SiteDistribution', {
      defaultRootObject: 'index.html',
      // Omitting domainNames/certificate (the useCustomDomain === false case)
      // is exactly what makes CloudFront issue its own *.cloudfront.net name
      // with a free default certificate — the zero-custom-domain path this
      // stack still supports for a fresh account with no Route 53 zone or
      // ACM cert of its own yet.
      domainNames: useCustomDomain ? [domainName!, `www.${domainName!}`] : undefined,
      certificate: useCustomDomain
        ? acm.Certificate.fromCertificateArn(this, 'SiteCertificate', certificateArn!)
        : undefined,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(siteBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
      },
      additionalBehaviors: {
        '/api/*': {
          origin: new origins.HttpOrigin(apiDomain, {
            protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
          }),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          // NOT ALL_VIEWER: that policy forwards the original Host header
          // (the CloudFront domain) straight through to API Gateway's
          // regional endpoint, which rejects it as a Host mismatch —
          // reproduced directly against the API (curl -H "Host: <cloudfront
          // domain>") and confirmed that's the exact cause of a live 403.
          // This AWS-managed policy is built for exactly this pairing: every
          // viewer header/cookie/query string except Host.
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        },
      },
      // Custom-domain path also gets the CloudFront default *.cloudfront.net
      // domain — CloudFront never turns that off, so the auto-generated
      // name keeps working as a fallback URL alongside the custom domain.
      enableLogging: true,
      logBucket: accessLogsBucket,
      logFilePrefix: 'cloudfront-access-logs/',
    });

    if (useCustomDomain) {
      const hostedZone = route53.HostedZone.fromHostedZoneAttributes(this, 'SiteHostedZone', {
        hostedZoneId: hostedZoneId!,
        zoneName: domainName!,
      });
      const target = route53.RecordTarget.fromAlias(
        new route53Targets.CloudFrontTarget(distribution),
      );
      new route53.ARecord(this, 'SiteAliasA', { zone: hostedZone, target });
      new route53.AaaaRecord(this, 'SiteAliasAAAA', { zone: hostedZone, target });
      new route53.ARecord(this, 'SiteAliasWwwA', {
        zone: hostedZone,
        recordName: `www.${domainName}`,
        target,
      });
      new route53.AaaaRecord(this, 'SiteAliasWwwAAAA', {
        zone: hostedZone,
        recordName: `www.${domainName}`,
        target,
      });
    }

    new s3deploy.BucketDeployment(this, 'FrontendDeployment', {
      sources: [s3deploy.Source.asset(path.join(__dirname, '..', '..', 'frontend', 'dist'))],
      destinationBucket: siteBucket,
      distribution,
      distributionPaths: ['/*'],
    });

    // Canonical public URL: the custom domain once configured, otherwise
    // CloudFront's own generated name. Backend CORS and the RUM app monitor
    // both key off this — kept in one place so the two behaviors (custom
    // domain vs. auto-generated) can't drift apart.
    const siteUrl = useCustomDomain
      ? `https://${domainName}`
      : `https://${distribution.distributionDomainName}`;

    // Accept both the canonical URL and the CloudFront default domain
    // (which CloudFront always keeps serving alongside any custom domain)
    // so the API/Lambda keep functioning for either — a stale bookmark, a
    // link shared before DNS propagated, or the *.cloudfront.net URL from
    // before this domain was added should never suddenly start seeing CORS
    // failures.
    const allowedOrigins = useCustomDomain
      ? [
          `https://${domainName}`,
          `https://www.${domainName}`,
          `https://${distribution.distributionDomainName}`,
        ]
      : [`https://${distribution.distributionDomainName}`];
    backendFn.addEnvironment('ALLOWED_ORIGINS', allowedOrigins.join(','));

    // ── Real User Monitoring (CloudWatch RUM) ──────────────────────────
    //
    // RUM matches events against the page's actual origin domain, so this
    // needs every domain visitors can actually load the site from: the
    // custom domain(s) once configured, and always the CloudFront default
    // name too (it keeps serving traffic regardless — see allowedOrigins
    // above). RUM's `domainList` (not the older singular `domain`) is what
    // supports more than one domain on a single app monitor. Every value
    // here is a CloudFormation token or a plain string derived from one, so
    // this remains correct with no manual post-deploy step whether or not
    // a custom domain is configured, and if the distribution is ever torn
    // down and recreated, the new random name flows through automatically.
    //
    // Anonymous (unauthenticated) ingestion only: a Cognito identity pool
    // with unauthenticated identities enabled hands out short-lived,
    // scoped-down credentials to every browser that loads the page, purely
    // so the RUM web client can call PutRumEvents. No sign-in, no PII, no
    // persistent per-visitor identity beyond what RUM itself tracks.
    const rumIdentityPool = new cognito.CfnIdentityPool(this, 'RumIdentityPool', {
      allowUnauthenticatedIdentities: true,
    });

    const rumUnauthenticatedRole = new iam.Role(this, 'RumUnauthenticatedRole', {
      assumedBy: new iam.FederatedPrincipal(
        'cognito-identity.amazonaws.com',
        {
          StringEquals: {
            'cognito-identity.amazonaws.com:aud': rumIdentityPool.ref,
          },
          'ForAnyValue:StringLike': {
            'cognito-identity.amazonaws.com:amr': 'unauthenticated',
          },
        },
        'sts:AssumeRoleWithWebIdentity',
      ),
    });

    new cognito.CfnIdentityPoolRoleAttachment(this, 'RumIdentityPoolRoleAttachment', {
      identityPoolId: rumIdentityPool.ref,
      roles: { unauthenticated: rumUnauthenticatedRole.roleArn },
    });

    const rumDomainList = useCustomDomain
      ? [domainName!, `www.${domainName!}`, distribution.distributionDomainName]
      : undefined;

    const rumAppMonitor = new rum.CfnAppMonitor(this, 'RumAppMonitor', {
      name: 'AstrologyConjunctionFinder',
      // domain (singular) and domainList are mutually exclusive; only one
      // is ever set depending on useCustomDomain.
      domain: useCustomDomain ? undefined : distribution.distributionDomainName,
      domainList: rumDomainList,
      cwLogEnabled: true, // also mirrors RUM events into CloudWatch Logs
      appMonitorConfiguration: {
        allowCookies: true,
        enableXRay: false,
        sessionSampleRate: 1, // low-traffic personal project — sample everything
        telemetries: ['errors', 'performance', 'http'],
        identityPoolId: rumIdentityPool.ref,
        guestRoleArn: rumUnauthenticatedRole.roleArn,
      },
    });

    // Scope the guest role down to exactly this app monitor, not every
    // app monitor in the account/region.
    rumUnauthenticatedRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['rum:PutRumEvents'],
        resources: [
          `arn:aws:rum:${this.region}:${this.account}:appmonitor/${rumAppMonitor.name}`,
        ],
      }),
    );

    new cdk.CfnOutput(this, 'SiteUrl', {
      value: siteUrl,
      description: 'Public HTTPS URL for the whole site (frontend + /api/*)',
    });
    new cdk.CfnOutput(this, 'ApiBaseUrl', {
      value: siteUrl,
      description:
        'Value to bake into VITE_API_BASE_URL for the frontend build (no /api suffix — frontend/src/api.ts appends /api/... itself, same convention as the http://localhost:8000 local default)',
    });
    new cdk.CfnOutput(this, 'DistributionId', {
      value: distribution.distributionId,
      description: 'CloudFront distribution ID (for manual invalidations)',
    });
    new cdk.CfnOutput(this, 'BucketName', {
      value: siteBucket.bucketName,
      description: 'Frontend S3 bucket name',
    });
    new cdk.CfnOutput(this, 'RumAppMonitorId', {
      value: rumAppMonitor.attrId,
      description: 'Value to bake into VITE_RUM_APPLICATION_ID for the frontend build',
    });
    new cdk.CfnOutput(this, 'RumIdentityPoolId', {
      value: rumIdentityPool.ref,
      description: 'Value to bake into VITE_RUM_IDENTITY_POOL_ID for the frontend build',
    });
    new cdk.CfnOutput(this, 'RumRegion', {
      value: this.region,
      description: 'Value to bake into VITE_RUM_REGION for the frontend build',
    });

    // ── CloudWatch Dashboard ─────────────────────────────────────────────
    //
    // One dashboard covering every layer real traffic actually passes
    // through: Lambda (the compute), API Gateway (the entry point in front
    // of it), CloudFront (the entry point in front of THAT, plus the static
    // frontend), the frontend S3 bucket, and CloudWatch RUM (what real
    // browsers experienced, not just what the backend reported). Grouped in
    // that same request-flow order so the layout reads top-to-bottom the
    // way a request actually travels.

    // CloudFront's metrics live only in us-east-1 regardless of which
    // region the distribution actually serves from or which region this
    // stack deploys to — a plain AWS fact, not a CDK quirk. Every
    // CloudFront Metric below sets region explicitly for that reason.
    const cloudFrontMetric = (metricName: string, statistic: string) =>
      new cloudwatch.Metric({
        namespace: 'AWS/CloudFront',
        metricName,
        dimensionsMap: {
          DistributionId: distribution.distributionId,
          Region: 'Global',
        },
        statistic,
        region: 'us-east-1',
        period: cdk.Duration.minutes(5),
      });

    // RUM's own L2 construct (CfnAppMonitor) has no metric*() helpers, so
    // these are built directly against the AWS/RUM namespace using the
    // real metric names/dimensions this app monitor actually publishes
    // (confirmed live via `aws cloudwatch list-metrics --namespace AWS/RUM`
    // against the deployed app monitor before writing this).
    const rumMetric = (metricName: string, statistic: string = 'Sum') =>
      new cloudwatch.Metric({
        namespace: 'AWS/RUM',
        metricName,
        dimensionsMap: { application_name: rumAppMonitor.name! },
        statistic,
        period: cdk.Duration.minutes(5),
      });

    const dashboard = new cloudwatch.Dashboard(this, 'ProjectDashboard', {
      dashboardName: 'AstrologyConjunctionFinder',
      defaultInterval: cdk.Duration.hours(3),
    });

    dashboard.addWidgets(
      new cloudwatch.TextWidget({
        markdown:
          '# Astrology Conjunction Finder\n' +
          `Live: ${siteUrl} — request flow top to bottom: CloudFront → (S3 static | API Gateway → Lambda). RUM is what real browsers experienced, independent of backend-reported numbers.`,
        width: 24,
        height: 2,
      }),
    );

    // ── CloudFront (first hop for every request, static or API) ─────────
    dashboard.addWidgets(
      new cloudwatch.TextWidget({ markdown: '## CloudFront', width: 24, height: 1 }),
    );
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Requests',
        left: [cloudFrontMetric('Requests', 'Sum')],
        width: 8,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Error rate (%)',
        left: [
          cloudFrontMetric('4xxErrorRate', 'Average'),
          cloudFrontMetric('5xxErrorRate', 'Average'),
        ],
        width: 8,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Bytes downloaded',
        left: [cloudFrontMetric('BytesDownloaded', 'Sum')],
        width: 8,
        height: 6,
      }),
    );

    // ── API Gateway (the /api/* entry point behind CloudFront) ──────────
    dashboard.addWidgets(
      new cloudwatch.TextWidget({ markdown: '## API Gateway (HTTP API)', width: 24, height: 1 }),
    );
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Request count',
        left: [httpApi.metricCount({ statistic: 'Sum' })],
        width: 8,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Client/server errors',
        left: [
          httpApi.metricClientError({ statistic: 'Sum' }),
          httpApi.metricServerError({ statistic: 'Sum' }),
        ],
        width: 8,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Latency (ms): total vs. Lambda integration',
        left: [
          httpApi.metricLatency({ statistic: 'p99' }),
          httpApi.metricIntegrationLatency({ statistic: 'p99' }),
        ],
        width: 8,
        height: 6,
      }),
    );

    // ── Lambda (the actual compute: FastAPI + pyswisseph) ────────────────
    dashboard.addWidgets(
      new cloudwatch.TextWidget({ markdown: '## Lambda (backend compute)', width: 24, height: 1 }),
    );
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Invocations vs. errors',
        left: [backendFn.metricInvocations({ statistic: 'Sum' })],
        right: [backendFn.metricErrors({ statistic: 'Sum' })],
        width: 8,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Duration (ms): p50 / p99 / max',
        left: [
          backendFn.metricDuration({ statistic: 'p50' }),
          backendFn.metricDuration({ statistic: 'p99' }),
          backendFn.metricDuration({ statistic: 'Maximum' }),
        ],
        // The function's own 30s hard timeout as a visual ceiling — any
        // duration bar approaching this line is a request about to be
        // killed by Lambda, not just "a bit slow".
        leftAnnotations: [
          {
            value: 30000,
            label: 'Lambda timeout (30s)',
            color: cloudwatch.Color.RED,
          },
        ],
        width: 8,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Throttles',
        left: [backendFn.metricThrottles({ statistic: 'Sum' })],
        width: 8,
        height: 6,
      }),
    );

    // ── S3 (frontend static asset origin behind CloudFront's default path) ─
    dashboard.addWidgets(
      new cloudwatch.TextWidget({ markdown: '## S3 (frontend bucket)', width: 24, height: 1 }),
    );
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Bucket size (bytes)',
        left: [
          new cloudwatch.Metric({
            namespace: 'AWS/S3',
            metricName: 'BucketSizeBytes',
            dimensionsMap: {
              BucketName: siteBucket.bucketName,
              StorageType: 'StandardStorage',
            },
            statistic: 'Average',
            // S3 storage metrics are only published once/day — a shorter
            // period just shows empty gaps between real datapoints.
            period: cdk.Duration.days(1),
          }),
        ],
        width: 12,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Object count',
        left: [
          new cloudwatch.Metric({
            namespace: 'AWS/S3',
            metricName: 'NumberOfObjects',
            dimensionsMap: {
              BucketName: siteBucket.bucketName,
              StorageType: 'AllStorageTypes',
            },
            statistic: 'Average',
            period: cdk.Duration.days(1),
          }),
        ],
        width: 12,
        height: 6,
      }),
    );

    // ── CloudWatch RUM (real browsers, independent of backend reporting) ──
    dashboard.addWidgets(
      new cloudwatch.TextWidget({
        markdown: '## Real User Monitoring — what browsers actually experienced',
        width: 24,
        height: 1,
      }),
    );
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Sessions & page views',
        left: [rumMetric('SessionCount'), rumMetric('PageViewCount')],
        width: 8,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Client-observed errors',
        left: [
          rumMetric('JsErrorCount'),
          rumMetric('Http4xxCount'),
          rumMetric('Http5xxCount'),
        ],
        width: 8,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Page load performance (ms)',
        left: [
          rumMetric('WebVitalsTimeToFirstByte', 'Average'),
          rumMetric('WebVitalsLargestContentfulPaint', 'Average'),
          rumMetric('PerformanceNavigationDuration', 'Average'),
        ],
        width: 8,
        height: 6,
      }),
    );

    new cdk.CfnOutput(this, 'DashboardUrl', {
      value: `https://${this.region}.console.aws.amazon.com/cloudwatch/home?region=${this.region}#dashboards:name=${dashboard.dashboardName}`,
      description: 'Direct link to the CloudWatch dashboard for this project',
    });
  }
}
