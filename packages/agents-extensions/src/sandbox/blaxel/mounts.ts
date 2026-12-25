import {
  SandboxMountError,
  SandboxUnsupportedFeatureError,
  type Entry,
  type GCSMount,
  type Mount,
  type R2Mount,
  type S3Mount,
} from '@openai/agents-core/sandbox';
import { createHash } from 'node:crypto';
import {
  safeKillPidFileCommand,
  safePidFileKillFunctionCommand,
  type RemoteMountCommand,
  type RemoteMountCommandResult,
} from '../shared/inContainerMounts';
import { isRecord, readOptionalString, shellQuote } from '../shared';
import { validateCredentialPair as validateSandboxCredentialPair } from '@openai/agents-core/sandbox/internal';

const GCSFUSE_VERSION = '3.4.4';
const GCSFUSE_AMD64_DEB_SHA256 =
  '406945ecc736e8cf0eee92a617fd4a038d138c9c31e48980b99862a5f1f55bb5';
const GCSFUSE_ARM64_DEB_SHA256 =
  '8587fe2ee274075d8ec5a363e32761bc523a72c531922a69dd35035a371fdf3a';

export type BlaxelBucketProvider = 's3' | 'r2' | 'gcs';

export type BlaxelCloudBucketMountConfig = {
  provider: BlaxelBucketProvider;
  bucket: string;
  mountPath: string;
  artifactScope: string;
  readOnly: boolean;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  region?: string;
  endpointUrl?: string;
  prefix?: string;
  serviceAccountCredentials?: string;
  serviceAccountFile?: string;
  accessToken?: string;
};

export type BlaxelFuseMountHandle = {
  tokenServerPidPath?: string;
};

export function blaxelFuseMountHandle(
  entry: Entry,
  mountPath: string,
  artifactScope: string,
): BlaxelFuseMountHandle {
  if (!isBlaxelCloudBucketMountEntry(entry)) {
    return {};
  }
  const config = buildBlaxelCloudBucketMountConfig(
    entry,
    mountPath,
    artifactScope,
  );
  return usesGcsAccessTokenSecret(config)
    ? {
        tokenServerPidPath: gcsAccessTokenArtifactPaths(
          mountPath,
          artifactScope,
        ).pidPath,
      }
    : {};
}

export class BlaxelCloudBucketMountStrategy {
  readonly [key: string]: unknown;
  readonly type = 'blaxel_cloud_bucket';
}

export type BlaxelDriveMountConfig = {
  driveName: string;
  mountPath: string;
  drivePath: string;
  readOnly: boolean;
};

export type BlaxelDriveMountInit = {
  driveName: string;
  driveMountPath?: string;
  drivePath?: string;
  driveReadOnly?: boolean;
  source?: string;
  mountPath?: string;
  readOnly?: boolean;
  provider?: Mount['provider'];
  config?: Record<string, unknown>;
  description?: string;
  ephemeral?: boolean;
  group?: Mount['group'];
  permissions?: Mount['permissions'];
  mountStrategy?: BlaxelDriveMountStrategy | { type: 'blaxel_drive' };
};

export type BlaxelMountSecretWriter = (
  path: string,
  content: string,
) => Promise<void>;

export class BlaxelDriveMountStrategy {
  readonly [key: string]: unknown;
  readonly type = 'blaxel_drive';
}

export class BlaxelDriveMount implements Mount {
  readonly [key: string]: unknown;
  readonly type = 'mount';
  readonly driveName: string;
  readonly driveMountPath?: string;
  readonly drivePath: string;
  readonly driveReadOnly: boolean;
  readonly mountStrategy: BlaxelDriveMountStrategy | { type: 'blaxel_drive' };
  readonly source?: string;
  readonly mountPath?: string;
  readonly readOnly: boolean;
  readonly provider?: Mount['provider'];
  readonly config?: Record<string, unknown>;
  readonly description?: string;
  readonly ephemeral?: boolean;
  readonly group?: Mount['group'];
  readonly permissions?: Mount['permissions'];

  constructor(init: BlaxelDriveMountInit) {
    this.driveName = init.driveName;
    this.driveMountPath = init.driveMountPath;
    this.drivePath = init.drivePath ?? '/';
    this.driveReadOnly = init.driveReadOnly ?? init.readOnly ?? false;
    this.mountStrategy = init.mountStrategy ?? new BlaxelDriveMountStrategy();
    this.source = init.source;
    this.mountPath = init.mountPath ?? init.driveMountPath;
    this.readOnly = this.driveReadOnly;
    this.provider = init.provider;
    this.config = init.config;
    this.description = init.description;
    this.ephemeral = init.ephemeral;
    this.group = init.group;
    this.permissions = init.permissions;
  }
}

export type BlaxelDriveApi = {
  list?(): Promise<unknown>;
  mount(
    driveName: string,
    mountPath: string,
    drivePath?: string,
    readOnly?: boolean,
  ): Promise<unknown>;
  unmount(mountPath: string): Promise<unknown>;
};

export function isBlaxelCloudBucketMountEntry(
  entry: Entry,
): entry is S3Mount | R2Mount | GCSMount {
  return (
    isBlaxelBucketMount(entry) &&
    entry.mountStrategy?.type === 'blaxel_cloud_bucket'
  );
}

export function isBlaxelDriveMountEntry(
  entry: Entry,
): entry is BlaxelDriveMount {
  const value = entry as {
    type?: string;
    mountStrategy?: { type?: unknown };
  };
  return (
    (value.type === 'mount' || value.type === 'blaxel_drive_mount') &&
    value.mountStrategy?.type === 'blaxel_drive'
  );
}

export async function mountBlaxelCloudBucket(args: {
  entry: Entry;
  mountPath: string;
  artifactScope: string;
  runCommand: RemoteMountCommand;
  writeSecretFile: BlaxelMountSecretWriter;
  revalidateMountAuthority?: () => Promise<void>;
}): Promise<BlaxelFuseMountHandle> {
  if (!isBlaxelCloudBucketMountEntry(args.entry)) {
    throw new SandboxUnsupportedFeatureError(
      'BlaxelSandboxClient only supports BlaxelCloudBucketMountStrategy cloud bucket mount entries.',
      {
        provider: 'blaxel',
        feature: 'entry.mountStrategy',
        mountType: args.entry.type,
        strategyType: mountStrategyType(args.entry),
      },
    );
  }

  const config = buildBlaxelCloudBucketMountConfig(
    args.entry,
    args.mountPath,
    args.artifactScope,
  );
  await args.revalidateMountAuthority?.();
  try {
    await materializeBlaxelCloudBucketSecrets(config, args.writeSecretFile);
    await args.revalidateMountAuthority?.();
    if (config.provider === 'gcs') {
      await runBlaxelMountScript(
        args.runCommand,
        buildGcsFuseMountScript(config),
      );
      return blaxelFuseMountHandle(
        args.entry,
        args.mountPath,
        args.artifactScope,
      );
    }
    await runBlaxelMountScript(args.runCommand, buildS3FuseMountScript(config));
    return {};
  } catch {
    let cleanupFailed = false;
    try {
      await cleanupBlaxelCloudBucketSecrets(config, args.runCommand);
    } catch {
      cleanupFailed = true;
    }
    throw new SandboxMountError(
      cleanupFailed
        ? 'Blaxel cloud bucket mount failed and credential cleanup could not complete.'
        : 'Blaxel cloud bucket mount failed.',
      {
        provider: 'blaxel',
        operation: 'mount cloud bucket',
        ...(cleanupFailed ? { cleanupFailed: true } : {}),
      },
      'mount_failed',
    );
  }
}

export async function unmountBlaxelFuseMount(args: {
  mountPath: string;
  artifactScope: string;
  runCommand: RemoteMountCommand;
  handle?: BlaxelFuseMountHandle;
}): Promise<void> {
  const {
    pidPath: tokenPidPath,
    socketPath: tokenSocketPath,
    serverPath: tokenServerPath,
    payloadPath: tokenPayloadPath,
  } = gcsAccessTokenArtifactPaths(args.mountPath, args.artifactScope);
  const tokenServerCleanup = args.handle?.tokenServerPidPath
    ? [
        safePidFileKillFunctionCommand(),
        safeKillPidFileCommand({
          pidFile: shellQuote(args.handle.tokenServerPidPath),
          expectedCmdlineFragments: [tokenServerPath, tokenSocketPath],
          requireTermination: true,
        }),
        'helper_status=$?',
        `rm -f -- ${[
          tokenPidPath,
          tokenSocketPath,
          tokenServerPath,
          tokenPayloadPath,
        ]
          .map(shellQuote)
          .join(' ')}`,
      ].join('; ')
    : 'helper_status=0';
  let result: RemoteMountCommandResult;
  try {
    result = await args.runCommand(
      `${[
        `fusermount -u ${shellQuote(args.mountPath)} >/dev/null 2>&1`,
        `fusermount3 -u ${shellQuote(args.mountPath)} >/dev/null 2>&1`,
        `umount ${shellQuote(args.mountPath)} >/dev/null 2>&1`,
        `umount -l ${shellQuote(args.mountPath)} >/dev/null 2>&1`,
      ].join(
        ' || ',
      )}; unmount_status=$?; ${tokenServerCleanup}; [ "$unmount_status" -eq 0 ] && [ "$helper_status" -eq 0 ]`,
      { timeoutMs: 30_000 },
    );
  } catch {
    throw new SandboxMountError('Blaxel cloud bucket unmount failed.', {
      provider: 'blaxel',
      operation: 'unmount cloud bucket',
    });
  }
  if (result.status !== 0) {
    throw new SandboxMountError('Blaxel cloud bucket unmount failed.', {
      provider: 'blaxel',
      status: result.status,
    });
  }
}

export async function mountBlaxelDrive(args: {
  entry: Entry;
  mountPath: string;
  drives?: BlaxelDriveApi;
}): Promise<BlaxelDriveMountConfig> {
  if (!isBlaxelDriveMountEntry(args.entry)) {
    throw new SandboxUnsupportedFeatureError(
      'BlaxelDriveMountStrategy requires a BlaxelDriveMount entry.',
      {
        provider: 'blaxel',
        feature: 'entry.mountStrategy',
        mountType: args.entry.type,
        strategyType: mountStrategyType(args.entry),
      },
    );
  }
  if (!args.drives?.mount) {
    throw new SandboxMountError(
      'Blaxel drive mounts require the sandbox drives API.',
      {
        provider: 'blaxel',
        mountType: args.entry.type,
      },
    );
  }

  const config = buildBlaxelDriveMountConfig(args.entry, args.mountPath);
  const result = await args.drives.mount(
    config.driveName,
    config.mountPath,
    config.drivePath,
    config.readOnly,
  );
  if (isRecord(result)) {
    const details = { provider: 'blaxel', operation: 'mount drive' };
    if (result.success === false) {
      throw new SandboxMountError(
        'Blaxel drive mount failed.',
        details,
        'mount_failed',
      );
    }
    if (config.readOnly && result.readOnly === false) {
      // Undo the mount at the validated target, never a provider-supplied path.
      const message = 'Blaxel reported a writable mount for a read-only drive.';
      try {
        await unmountBlaxelDrive({
          drives: args.drives,
          mountPath: config.mountPath,
        });
      } catch {
        throw new SandboxMountError(
          message + ' Drive cleanup failed.',
          { ...details, cleanupFailed: true },
          'mount_failed',
        );
      }
      throw new SandboxMountError(message, details, 'mount_failed');
    }
  }
  return config;
}

export async function unmountBlaxelDrive(args: {
  mountPath: string;
  drives?: BlaxelDriveApi;
}): Promise<void> {
  if (args.drives?.unmount) {
    const result = await args.drives.unmount(args.mountPath);
    if (isRecord(result) && result.success === false) {
      throw new SandboxMountError('Blaxel drive unmount failed.', {
        provider: 'blaxel',
        operation: 'unmount drive',
      });
    }
  }
}

export function buildBlaxelCloudBucketMountConfig(
  entry: S3Mount | R2Mount | GCSMount,
  mountPath: string,
  artifactScope: string,
): BlaxelCloudBucketMountConfig {
  if (entry.type === 's3_mount') {
    const accessKeyId = readOptionalString(entry, 'accessKeyId');
    const secretAccessKey = readOptionalString(entry, 'secretAccessKey');
    validateCredentialPair({
      accessKeyId,
      secretAccessKey,
      mountType: entry.type,
    });
    return {
      provider: 's3',
      bucket: entry.bucket,
      mountPath,
      artifactScope,
      readOnly: entry.readOnly ?? true,
      accessKeyId,
      secretAccessKey,
      sessionToken: readOptionalString(entry, 'sessionToken'),
      region: entry.region,
      endpointUrl: entry.endpointUrl,
      prefix: entry.prefix,
    };
  }

  if (entry.type === 'r2_mount') {
    validateCredentialPair({
      accessKeyId: readOptionalString(entry, 'accessKeyId'),
      secretAccessKey: readOptionalString(entry, 'secretAccessKey'),
      mountType: entry.type,
    });
    const customDomain = readOptionalString(entry, 'customDomain');
    if (!customDomain && !entry.accountId) {
      throw new SandboxMountError(
        'Blaxel R2 bucket mounts require accountId or customDomain.',
        {
          provider: 'blaxel',
          mountType: entry.type,
        },
      );
    }
    return {
      provider: 'r2',
      bucket: entry.bucket,
      mountPath,
      artifactScope,
      readOnly: entry.readOnly ?? true,
      accessKeyId: readOptionalString(entry, 'accessKeyId'),
      secretAccessKey: readOptionalString(entry, 'secretAccessKey'),
      endpointUrl:
        customDomain ?? `https://${entry.accountId}.r2.cloudflarestorage.com`,
      prefix: entry.prefix,
    };
  }

  const accessId = readOptionalString(entry, 'accessId');
  const secretAccessKey = readOptionalString(entry, 'secretAccessKey');
  validateCredentialPair({
    accessKeyId: accessId,
    secretAccessKey,
    mountType: entry.type,
  });
  if (accessId && secretAccessKey) {
    return {
      provider: 's3',
      bucket: entry.bucket,
      mountPath,
      artifactScope,
      readOnly: entry.readOnly ?? true,
      accessKeyId: accessId,
      secretAccessKey,
      region: entry.region,
      endpointUrl: entry.endpointUrl ?? 'https://storage.googleapis.com',
      prefix: entry.prefix,
    };
  }

  return {
    provider: 'gcs',
    bucket: entry.bucket,
    mountPath,
    artifactScope,
    readOnly: entry.readOnly ?? true,
    serviceAccountCredentials: readOptionalString(
      entry,
      'serviceAccountCredentials',
    ),
    serviceAccountFile: readOptionalString(entry, 'serviceAccountFile'),
    accessToken: readOptionalString(entry, 'accessToken'),
    prefix: entry.prefix,
  };
}

function buildBlaxelDriveMountConfig(
  entry: BlaxelDriveMount,
  mountPath: string,
): BlaxelDriveMountConfig {
  return {
    driveName: entry.driveName,
    mountPath,
    drivePath: entry.drivePath ?? '/',
    readOnly: entry.driveReadOnly ?? entry.readOnly ?? false,
  };
}

function buildS3FuseMountScript(config: BlaxelCloudBucketMountConfig): string {
  const credentialPath = s3fsCredentialPath(
    config.mountPath,
    config.artifactScope,
  );
  const credentials =
    config.accessKeyId && config.secretAccessKey
      ? `${config.accessKeyId}:${config.secretAccessKey}${
          config.sessionToken ? `:${config.sessionToken}` : ''
        }`
      : undefined;
  let bucket = config.bucket;
  if (config.prefix) {
    let start = 0;
    let end = config.prefix.length;
    while (start < end && config.prefix[start] === '/') {
      start++;
    }
    while (end > start && config.prefix[end - 1] === '/') {
      end--;
    }
    bucket = `${config.bucket}:/${config.prefix.slice(start, end)}`;
  }
  const options = [
    'allow_other',
    'nonempty',
    credentials ? `passwd_file=${credentialPath}` : 'public_bucket=1',
    ...(config.endpointUrl ? [`url=${config.endpointUrl}`] : []),
    ...(!config.endpointUrl && config.region
      ? [
          `url=https://s3.${config.region}.amazonaws.com`,
          `endpoint=${config.region}`,
        ]
      : []),
    ...(config.provider === 'r2' ? ['sigv4'] : []),
    ...(config.readOnly ? ['ro'] : []),
  ];

  const command = [
    ensureBlaxelToolCommand('s3fs'),
    `mkdir -p -- ${shellQuote(config.mountPath)}`,
    ...(credentials ? [`chmod 600 ${shellQuote(credentialPath)}`] : []),
    [
      's3fs',
      shellQuote(bucket),
      shellQuote(config.mountPath),
      '-o',
      shellQuote(options.join(',')),
    ].join(' '),
  ].join(' && ');
  if (!credentials) {
    return command;
  }
  return `${command}; status=$?; rm -f -- ${shellQuote(credentialPath)}; cleanup_status=$?; [ "$status" -ne 0 ] && exit "$status"; exit "$cleanup_status"`;
}

function buildGcsFuseMountScript(config: BlaxelCloudBucketMountConfig): string {
  const keyPath = gcsCredentialPath(config.mountPath, config.artifactScope);
  const {
    serverPath: tokenServerPath,
    socketPath: tokenSocketPath,
    pidPath: tokenPidPath,
    payloadPath: tokenPayloadPath,
  } = gcsAccessTokenArtifactPaths(config.mountPath, config.artifactScope);
  const tokenUrl = `unix://${tokenSocketPath}`;
  const hasAuth = hasGcsAuth(config);
  const usesAccessToken = usesGcsAccessTokenSecret(config);
  const options = [
    ...(config.serviceAccountCredentials
      ? [`--key-file=${keyPath}`]
      : config.serviceAccountFile
        ? [`--key-file=${config.serviceAccountFile}`]
        : usesAccessToken
          ? [`--token-url=${tokenUrl}`]
          : ['--anonymous-access']),
    ...(config.readOnly ? ['-o', 'ro'] : []),
  ];
  if (config.prefix) {
    let start = 0;
    let end = config.prefix.length;
    while (start < end && config.prefix[start] === '/') {
      start++;
    }
    while (end > start && config.prefix[end - 1] === '/') {
      end--;
    }
    options.push(`--only-dir=${config.prefix.slice(start, end)}`);
  }
  const command = [
    ensureBlaxelToolCommand('gcsfuse'),
    `mkdir -p -- ${shellQuote(config.mountPath)}`,
    ...(config.serviceAccountCredentials
      ? [`chmod 600 ${shellQuote(keyPath)}`]
      : []),
    ...(usesAccessToken
      ? buildGcsAccessTokenServerCommands({
          serverPath: tokenServerPath,
          socketPath: tokenSocketPath,
          pidPath: tokenPidPath,
          payloadPath: tokenPayloadPath,
        })
      : []),
    [
      'gcsfuse',
      ...options.map(shellQuote),
      shellQuote(config.bucket),
      shellQuote(config.mountPath),
    ].join(' '),
  ].join(' && ');
  if (!hasAuth || (!config.serviceAccountCredentials && !usesAccessToken)) {
    return command;
  }
  // Installation can fail before a token helper has a PID. Use the same
  // ownership checks as the provider's fallback cleanup in that case.
  const cleanup = usesAccessToken
    ? `if [ "$status" -ne 0 ]; then ${buildBlaxelCloudBucketSecretCleanupCommand(config)}; fi`
    : `rm -f -- ${shellQuote(keyPath)}`;
  return `${command}; status=$?; helper_status=0; ${cleanup}; cleanup_status=$?; [ "$helper_status" -ne 0 ] && exit "$helper_status"; [ "$status" -ne 0 ] && exit "$status"; exit "$cleanup_status"`;
}

function buildGcsAccessTokenServerCommands(args: {
  serverPath: string;
  socketPath: string;
  pidPath: string;
  payloadPath: string;
}): string[] {
  const serverScript = String.raw`import http.server
import os
import socketserver
import sys

socket_path = sys.argv[1]
token_payload_path = sys.argv[2]

with open(token_payload_path, "rb") as handle:
    token_payload = handle.read().rstrip(b"\n")

try:
    os.unlink(socket_path)
except FileNotFoundError:
    pass

class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(token_payload)))
        self.end_headers()
        self.wfile.write(token_payload)

    def log_message(self, format, *args):
        pass

with socketserver.UnixStreamServer(socket_path, Handler) as server:
    os.chmod(socket_path, 0o600)
    server.serve_forever()
`;
  const serverSetupAndStart = [
    `{ cat > ${shellQuote(args.serverPath)} <<'OPENAI_AGENTS_GCS_TOKEN_SERVER'\n${serverScript}OPENAI_AGENTS_GCS_TOKEN_SERVER\n}`,
    `chmod 600 ${shellQuote(args.payloadPath)}`,
    `{ python3 ${shellQuote(args.serverPath)} ${shellQuote(args.socketPath)} ${shellQuote(args.payloadPath)} >/dev/null 2>&1 & printf %s "$!" > ${shellQuote(args.pidPath)}; }`,
  ].join(' && ');
  return [
    `{ ${ensurePythonCommand()}; }`,
    serverSetupAndStart,
    `for i in 1 2 3 4 5 6 7 8 9 10; do [ -S ${shellQuote(args.socketPath)} ] && break; sleep 0.1; done`,
    `[ -S ${shellQuote(args.socketPath)} ]`,
    `rm -f -- ${shellQuote(args.payloadPath)}`,
  ];
}

async function materializeBlaxelCloudBucketSecrets(
  config: BlaxelCloudBucketMountConfig,
  writeSecretFile: BlaxelMountSecretWriter,
): Promise<void> {
  if (config.provider !== 'gcs') {
    if (config.accessKeyId && config.secretAccessKey) {
      await writeSecretFile(
        s3fsCredentialPath(config.mountPath, config.artifactScope),
        `${config.accessKeyId}:${config.secretAccessKey}${
          config.sessionToken ? `:${config.sessionToken}` : ''
        }`,
      );
    }
    return;
  }

  if (config.serviceAccountCredentials) {
    await writeSecretFile(
      gcsCredentialPath(config.mountPath, config.artifactScope),
      config.serviceAccountCredentials,
    );
  }
  if (usesGcsAccessTokenSecret(config)) {
    await writeSecretFile(
      gcsAccessTokenArtifactPaths(config.mountPath, config.artifactScope)
        .payloadPath,
      JSON.stringify({
        access_token: config.accessToken,
        token_type: 'Bearer',
      }),
    );
  }
}

async function cleanupBlaxelCloudBucketSecrets(
  config: BlaxelCloudBucketMountConfig,
  runCommand: RemoteMountCommand,
): Promise<void> {
  const command = buildBlaxelCloudBucketSecretCleanupCommand(config);
  if (!command) {
    return;
  }
  let result: RemoteMountCommandResult;
  try {
    result = await runCommand(command, { timeoutMs: 30_000 });
  } catch {
    throw new SandboxMountError(
      'Blaxel cloud bucket credential cleanup failed.',
      {
        provider: 'blaxel',
        operation: 'cleanup cloud bucket credentials',
      },
      'mount_failed',
    );
  }
  if (result.status !== 0) {
    throw new SandboxMountError(
      'Blaxel cloud bucket credential cleanup failed.',
      {
        provider: 'blaxel',
        operation: 'cleanup cloud bucket credentials',
        status: result.status,
      },
      'mount_failed',
    );
  }
}

function buildBlaxelCloudBucketSecretCleanupCommand(
  config: BlaxelCloudBucketMountConfig,
): string | undefined {
  if (config.provider !== 'gcs') {
    if (!config.accessKeyId || !config.secretAccessKey) {
      return undefined;
    }
    return `rm -f -- ${shellQuote(
      s3fsCredentialPath(config.mountPath, config.artifactScope),
    )}`;
  }

  const files: string[] = [];
  const commands: string[] = [];
  if (config.serviceAccountCredentials) {
    files.push(gcsCredentialPath(config.mountPath, config.artifactScope));
  }
  const usesAccessToken = usesGcsAccessTokenSecret(config);
  if (usesAccessToken) {
    const tokenPaths = gcsAccessTokenArtifactPaths(
      config.mountPath,
      config.artifactScope,
    );
    commands.push(
      safePidFileKillFunctionCommand(),
      'helper_status=0',
      `if [ -e ${shellQuote(tokenPaths.pidPath)} ]; then ${safeKillPidFileCommand(
        {
          pidFile: shellQuote(tokenPaths.pidPath),
          expectedCmdlineFragments: [
            tokenPaths.serverPath,
            tokenPaths.socketPath,
          ],
          requireTermination: true,
        },
      )} || helper_status=$?; fi`,
    );
    files.push(
      tokenPaths.pidPath,
      tokenPaths.socketPath,
      tokenPaths.serverPath,
      tokenPaths.payloadPath,
    );
  }
  if (files.length > 0) {
    if (!usesAccessToken) {
      commands.push('helper_status=0');
    }
    commands.push(
      `[ "$helper_status" -eq 0 ] && rm -f -- ${files.map(shellQuote).join(' ')}`,
      '[ "$helper_status" -eq 0 ]',
    );
  }
  return commands.length > 0 ? commands.join('; ') : undefined;
}

function s3fsCredentialPath(mountPath: string, artifactScope: string): string {
  return `/tmp/s3fs-passwd-${safeId(`${artifactScope}:${mountPath}`)}`;
}

function gcsCredentialPath(mountPath: string, artifactScope: string): string {
  return `/tmp/gcs-creds-${safeId(`${artifactScope}:${mountPath}`)}.json`;
}

function gcsAccessTokenArtifactPaths(
  mountPath: string,
  artifactScope: string,
): {
  serverPath: string;
  socketPath: string;
  pidPath: string;
  payloadPath: string;
} {
  const prefix = `/tmp/gcs-access-token-${safeId(
    `${artifactScope}:${mountPath}`,
  )}`;
  return {
    serverPath: `${prefix}.py`,
    socketPath: `${prefix}.sock`,
    pidPath: `${prefix}.pid`,
    payloadPath: `${prefix}.json`,
  };
}

function usesGcsAccessTokenSecret(
  config: BlaxelCloudBucketMountConfig,
): boolean {
  return Boolean(
    config.provider === 'gcs' &&
    config.accessToken &&
    !config.serviceAccountCredentials &&
    !config.serviceAccountFile,
  );
}

function ensurePythonCommand(): string {
  return [
    'command -v python3 >/dev/null 2>&1',
    'if command -v apk >/dev/null 2>&1; then apk add --no-cache python3; else apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3; fi',
  ].join(' || ');
}

function hasGcsAuth(config: BlaxelCloudBucketMountConfig): boolean {
  return Boolean(
    config.serviceAccountCredentials ||
    config.serviceAccountFile ||
    config.accessToken,
  );
}

function ensureBlaxelToolCommand(tool: 's3fs' | 'gcsfuse'): string {
  if (tool === 's3fs') {
    return [
      'command -v s3fs >/dev/null 2>&1',
      'if command -v apk >/dev/null 2>&1; then apk add --no-cache s3fs-fuse; else apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq s3fs; fi',
    ].join(' || ');
  }

  return [
    'command -v gcsfuse >/dev/null 2>&1',
    buildPinnedGcsFuseInstallCommand(),
  ].join(' || ');
}

function buildPinnedGcsFuseInstallCommand(): string {
  const debUrlPrefix = `https://github.com/GoogleCloudPlatform/gcsfuse/releases/download/v${GCSFUSE_VERSION}/gcsfuse_${GCSFUSE_VERSION}_`;
  // Keep traps local to installation. The surrounding mount uses && and ||,
  // so explicitly propagate failures instead of relying on shell errexit.
  return `(
  tmp_dir='' bin_dir='' helper_dir=''
  cleanup() {
    status=$?
    trap '' HUP INT TERM
    for dir in "$helper_dir" "$bin_dir" "$tmp_dir"; do
      if [ -n "$dir" ]; then
        rm -rf -- "$dir" || { [ "$status" -ne 0 ] || status=1; }
      fi
    done
    exit "$status"
  }
  trap cleanup EXIT
  trap 'exit 1' HUP INT TERM

  case "$(uname -m)" in
    x86_64|amd64) GCSFUSE_DEB_ARCH=amd64; GCSFUSE_DEB_SHA256=${shellQuote(GCSFUSE_AMD64_DEB_SHA256)} ;;
    aarch64|arm64) GCSFUSE_DEB_ARCH=arm64; GCSFUSE_DEB_SHA256=${shellQuote(GCSFUSE_ARM64_DEB_SHA256)} ;;
    *) printf "Unsupported gcsfuse architecture: %s\\n" "$(uname -m)" >&2; exit 1 ;;
  esac
  GCSFUSE_DEB_URL=${shellQuote(debUrlPrefix)}$GCSFUSE_DEB_ARCH.deb
  tmp_dir="$(mktemp -d /tmp/gcsfuse.XXXXXX)" || exit $?
  deb="$tmp_dir/gcsfuse.deb"
  if command -v apk >/dev/null 2>&1; then
    apk add --no-cache fuse curl binutils tar xz coreutils ca-certificates || exit $?
  else
    apt-get update -qq || exit $?
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates || exit $?
  fi
  curl -fsSL "$GCSFUSE_DEB_URL" -o "$deb" || exit $?
  printf '%s  %s\\n' "$GCSFUSE_DEB_SHA256" "$deb" | sha256sum -c - || exit $?

  if command -v apk >/dev/null 2>&1; then
    cd "$tmp_dir" || exit $?
    ar x "$deb" || exit $?
    tar -xf data.tar.* ./usr/bin/gcsfuse ./sbin/mount.gcsfuse || exit $?
    bin_dir="$(mktemp -d /usr/bin/.gcsfuse.XXXXXX)" || exit $?
    helper_dir="$(mktemp -d /sbin/.gcsfuse.XXXXXX)" || exit $?
    install -m 0755 usr/bin/gcsfuse "$bin_dir/gcsfuse" || exit $?
    install -m 0755 sbin/mount.gcsfuse "$helper_dir/mount.gcsfuse" || exit $?
    ln -s mount.gcsfuse "$helper_dir/mount.fuse.gcsfuse" || exit $?
    mv -fT "$helper_dir/mount.gcsfuse" /sbin/mount.gcsfuse || exit $?
    mv -fT "$helper_dir/mount.fuse.gcsfuse" /sbin/mount.fuse.gcsfuse || exit $?
    mv -fT "$bin_dir/gcsfuse" /usr/bin/gcsfuse
  else
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$deb"
  fi
)`;
}

async function runBlaxelMountScript(
  runCommand: RemoteMountCommand,
  command: string,
): Promise<RemoteMountCommandResult> {
  let result: RemoteMountCommandResult;
  try {
    result = await runCommand(command, { timeoutMs: 300_000 });
  } catch {
    throw new SandboxMountError('Blaxel cloud bucket mount failed.', {
      provider: 'blaxel',
    });
  }
  if (result.status !== 0) {
    throw new SandboxMountError('Blaxel cloud bucket mount failed.', {
      provider: 'blaxel',
      status: result.status,
    });
  }
  return result;
}

function isBlaxelBucketMount(
  entry: Entry,
): entry is S3Mount | R2Mount | GCSMount {
  return (
    entry.type === 's3_mount' ||
    entry.type === 'r2_mount' ||
    entry.type === 'gcs_mount'
  );
}

function validateCredentialPair(args: {
  accessKeyId?: string;
  secretAccessKey?: string;
  mountType: string;
}): void {
  validateSandboxCredentialPair({
    accessKeyId: args.accessKeyId,
    secretAccessKey: args.secretAccessKey,
    message:
      'Blaxel cloud bucket mounts require both accessKeyId and secretAccessKey when either is provided.',
    details: {
      provider: 'blaxel',
      mountType: args.mountType,
    },
  });
}

function mountStrategyType(entry: Entry): unknown {
  return (entry as { mountStrategy?: { type?: unknown } }).mountStrategy?.type;
}

function safeId(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
