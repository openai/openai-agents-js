import console from 'node:console';
import fs from 'node:fs/promises';
import { createWriteStream, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';

/**
 * Run all example start scripts in order.
 *
 * Usage:
 *   node scripts/run-example-starts.mjs --dry-run                # list only
 *   node scripts/run-example-starts.mjs --filter basic           # run only matches
 *   node scripts/run-example-starts.mjs --include-interactive    # include HITL/interactive scripts
 *   node scripts/run-example-starts.mjs --include-server         # include server-like scripts
 *   node scripts/run-example-starts.mjs --include-audio          # include realtime/voice scripts
 *   node scripts/run-example-starts.mjs --include-external       # include scripts needing extra services
 *   node scripts/run-example-starts.mjs --fail-fast              # stop after first failure
 *   node scripts/run-example-starts.mjs --print-auto-skip        # show the auto-skip list and exit
 *
 * Via package.json:
 *   pnpm examples:start-all --dry-run
 *   pnpm examples:start-all --filter basic
 *   pnpm examples:start-all --include-interactive
 */
export const START_PATTERN = /^start(?::|$)/;
export const SERVER_COMMAND_KEYWORDS = [
  'next',
  'vite',
  'serve',
  'server',
  'dev ',
];
export const SERVER_PATH_KEYWORDS = ['realtime', 'nextjs'];
export const AUDIO_PATH_KEYWORDS = ['realtime', 'voice', 'audio'];
export const EXTERNAL_COMMAND_KEYWORDS = [
  'prisma',
  'redis',
  'twilio',
  'dapr',
  'playwright',
];
export const EXTERNAL_STARTS = new Set(
  process.env.OPENROUTER_API_KEY ? ['ai-sdk:start'] : [],
);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const examplesDir = path.join(rootDir, 'examples');

export const DEFAULT_INTERACTIVE_INPUTS = new Map([
  ['agent-patterns:start:agents-as-tools', 'Hello to Spanish and French\n'],
  ['agent-patterns:start:agents-as-tools-conditional', '2\nHello\n'],
  ['agent-patterns:start:human-in-the-loop-server', 'y\n'],
  ['agent-patterns:start:deterministic', 'A short sci-fi story\n'],
  ['agent-patterns:start:llm-as-a-judge', 'A detective story\n'],
  ['agent-patterns:start:parallelization', 'Good morning\n'],
  ['agent-patterns:start:routing', 'Hola\nexit\n'],
  ['basic:start:chat', 'exit()\n'],
  ['basic:start:previous-response-id', 'n\n'],
  ['customer-service:start', 'Do you have wifi?\nexit\n'],
  ['financial-research-agent:start', 'AAPL latest earnings summary\n'],
  ['research-bot:start', 'Impact of electric vehicles on the grid\n'],
  ['handoffs:start:is-enabled', '2\nHello\n'],
  ['memory:start:file', 'n\n'],
  ['memory:start:memory', 'n\n'],
  ['memory:start:oai', 'n\n'],
  ['memory:start:prisma', 'n\n'],
  ['mcp:start:hosted-mcp-human-in-the-loop', 'y\n'],
  ['mcp:start:tool-filter', 'n\n'],
]);

export const EXCLUDED_STARTS = new Set([
  // This microphone demo needs manual browser interaction and a long-lived server.
  'live:start',
  // This Expo development-client app requires a native build and an interactive simulator or device.
  'realtime-react-native:start',
  // The documented entrypoint for this example is `dev`; `next start` is only for a built app server.
  'realtime-next:start',
  // This server is intended for manual browser-driven demo flows, not unattended batch validation.
  'ai-sdk-ui:start',
  // This example binds the default Next.js production port and conflicts with other `next start` demos in parallel auto-runs.
  'nextjs:start',
  // This example is a long-lived webhook server used for manual telephony demo flows.
  'realtime-twilio:start',
  // This example needs external webhook wiring and a Twilio-compatible webhook secret, so it is not suitable for batch auto-runs.
  'realtime-twilio-sip:start',
]);

const CONDITIONAL_AUTO_SKIP_RULES = [
  {
    name: 'connectors:start',
    requiredEnv: ['GOOGLE_CALENDAR_AUTHORIZATION'],
    reason: 'missing GOOGLE_CALENDAR_AUTHORIZATION',
  },
];

export const CODEX_SANDBOX_AUTO_SKIP = new Map([
  [
    'agent-patterns:start:hosted-multi-agent',
    "Codex sandbox does not support this example's WebSocket connection",
  ],
  [
    'sandbox:start:e2b',
    'Codex sandbox blocks this external sandbox provider connection',
  ],
  [
    'tools:start:computer-use',
    'Codex sandbox blocks the local Playwright browser process',
  ],
  [
    'tools:start:computer-use-hitl',
    'Codex sandbox blocks the local Playwright browser process',
  ],
]);

export const DEFAULT_AUTO_SKIP = [
  // Host shell commands require an operator to review every command batch.
  'tools:start:shell',
  'tools:start:local-shell',
  // Requires external connector auth not available in auto runs.
  'connectors:start',
  // Approval-prompt example that still needs manual input.
  'mcp:start:hosted-mcp-on-approval',
  // This remote worker can return an HTML provider restriction instead of the API response.
  'sandbox:start:cloudflare',
  // Run Daytona manually with an active organization and available credits.
  'sandbox:start:daytona',
  // Temporarily disabled due to the credential issues.
  'sandbox:start:vercel',
  // Depends on a local Codex binary that macOS may quarantine or remove.
  'tools:start:codex',
  'tools:start:codex-same-thread',
];

const EXPECTED_FAILURE_PATTERNS = [
  {
    name: 'connectors:start',
    match: /must specify 'authorization' parameter with 'connector_id'/i,
    reason:
      'Connector sample requires external authorization not provided in auto run.',
  },
  {
    name: 'model-providers:start:custom-example-global',
    match: /please set example_base_url.*example_api_key.*example_model_name/i,
    reason: 'Custom provider sample needs EXAMPLE_* envs.',
  },
  {
    name: 'model-providers:start:custom-example-provider',
    match: /please set example_base_url.*example_api_key.*example_model_name/i,
    reason: 'Custom provider sample needs EXAMPLE_* envs.',
  },
];

const TRANSIENT_PNPM_WORKSPACE_STATE_PATTERNS = [
  /Unexpected end of JSON input/i,
  /loadWorkspaceState/i,
];

const SERIALIZED_EXAMPLE_STARTS = new Set(['sandbox:start:memory-generation']);

const parseArgs = (args) => {
  let dryRun = false;
  let filter = null;
  // Environment overrides allow CI/automation to skip interactive/server/audio/external by default.
  // CLI flags still take precedence when explicitly provided.
  const defaultIncludeServer = envFlag('EXAMPLES_INCLUDE_SERVER') ?? false;
  const defaultIncludeInteractive =
    envFlag('EXAMPLES_INCLUDE_INTERACTIVE') ?? false;
  const defaultIncludeAudio = envFlag('EXAMPLES_INCLUDE_AUDIO') ?? false;
  const defaultIncludeExternal = envFlag('EXAMPLES_INCLUDE_EXTERNAL') ?? false;
  const envInteractiveModeRaw =
    process.env.EXAMPLES_INTERACTIVE_MODE?.toLowerCase();
  const envInteractiveMode =
    envInteractiveModeRaw === 'auto'
      ? 'auto'
      : envInteractiveModeRaw === 'prompt'
        ? 'prompt'
        : null;
  const defaultInteractiveMode = envInteractiveMode ?? 'auto';

  let printAutoSkip = false;
  let includeServer = defaultIncludeServer;
  let includeInteractive = defaultIncludeInteractive;
  let includeAudio = defaultIncludeAudio;
  let includeExternal = defaultIncludeExternal;
  let failFast = false;
  let verbose = false;
  let interactiveMode = defaultInteractiveMode;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }

    if (arg === '--filter' || arg === '-f') {
      filter = args[index + 1] ?? null;
      index += 1;
      continue;
    }

    if (arg === '--include-server') {
      includeServer = true;
      continue;
    }

    if (arg === '--include-interactive') {
      includeInteractive = true;
      continue;
    }

    if (arg === '--include-audio') {
      includeAudio = true;
      continue;
    }

    if (arg === '--include-external') {
      includeExternal = true;
      continue;
    }

    if (arg === '--auto-input') {
      interactiveMode = 'auto';
      continue;
    }

    if (arg === '--fail-fast') {
      failFast = true;
      continue;
    }

    if (arg === '--verbose') {
      verbose = true;
      continue;
    }

    if (arg === '--print-auto-skip') {
      printAutoSkip = true;
      continue;
    }

    console.warn(`Ignoring unknown argument: ${arg}`);
  }

  return {
    dryRun,
    filter,
    includeServer,
    includeInteractive,
    includeAudio,
    includeExternal,
    interactiveMode,
    failFast,
    verbose,
    printAutoSkip,
  };
};

const envFlag = (name) => {
  const value = process.env[name];
  if (value === undefined) {
    return null;
  }

  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
};

const INTERACTIVE_SOURCE_KEYWORDS = [
  'interruptions',
  'auto_approve_hitl',
  'auto_approve_mcp',
  'approve(',
  'reject(',
];

const interactiveSourceCache = new Map();

const resolveScriptPath = (start) => {
  const tokens = start.command.split(/\s+/);
  for (const rawToken of tokens) {
    const token = rawToken.replace(/^['"]|['"]$/g, '');
    if (token.startsWith('-')) {
      continue;
    }
    if (/\.(mjs|cjs|js|mts|cts|ts|tsx)$/i.test(token)) {
      return path.resolve(start.dir, token);
    }
  }
  return null;
};

const isLikelyInteractiveFromSource = (start) => {
  const scriptPath = resolveScriptPath(start);
  if (!scriptPath) {
    return false;
  }

  if (interactiveSourceCache.has(scriptPath)) {
    return interactiveSourceCache.get(scriptPath);
  }

  try {
    const source = readFileSync(scriptPath, 'utf-8').toLowerCase();
    const hasSignal = INTERACTIVE_SOURCE_KEYWORDS.some((keyword) =>
      source.includes(keyword),
    );
    interactiveSourceCache.set(scriptPath, hasSignal);
    return hasSignal;
  } catch (_error) {
    interactiveSourceCache.set(scriptPath, false);
    return false;
  }
};

const isInteractiveStart = (start) => {
  const name = `${start.packageName}:${start.scriptName}`;
  const keyWithDir = `${path.basename(start.dir)}:${start.scriptName}`;
  const nameLower = name.toLowerCase();
  const commandLower = start.command.toLowerCase();
  return (
    nameLower.includes('hitl') ||
    nameLower.includes('human-in-the-loop') ||
    nameLower.includes('human_in_the_loop') ||
    commandLower.includes('human-in-the-loop') ||
    commandLower.includes('readline') ||
    isLikelyInteractiveFromSource(start) ||
    DEFAULT_INTERACTIVE_INPUTS.has(name) ||
    DEFAULT_INTERACTIVE_INPUTS.has(keyWithDir)
  );
};

export const loadAutoSkip = () => {
  const envList = process.env.EXAMPLES_AUTO_SKIP;
  if (envList && envList.trim()) {
    return new Set(
      envList
        .split(/[\s,]+/)
        .map((entry) => entry.trim())
        .filter(Boolean),
    );
  }
  return new Set(DEFAULT_AUTO_SKIP);
};

const getStartName = (startOrName) =>
  typeof startOrName === 'string'
    ? startOrName
    : `${startOrName.packageName}:${startOrName.scriptName}`;

const isExcludedStart = (startOrName) =>
  EXCLUDED_STARTS.has(getStartName(startOrName));

export const getConditionalAutoSkipReason = (
  startOrName,
  environment = process.env,
) => {
  const name = getStartName(startOrName);

  if (environment.CODEX_SANDBOX?.trim()) {
    const codexSandboxReason = CODEX_SANDBOX_AUTO_SKIP.get(name);
    if (codexSandboxReason) {
      return codexSandboxReason;
    }
  }

  const rule = CONDITIONAL_AUTO_SKIP_RULES.find((entry) => entry.name === name);
  if (!rule) {
    return null;
  }

  const missingEnv = rule.requiredEnv.find((key) => {
    const value = environment[key];
    return typeof value !== 'string' || value.trim().length === 0;
  });

  return missingEnv ? rule.reason : null;
};

const matchesFilter = (start, filter) => {
  if (!filter) {
    return true;
  }

  const needle = filter.toLowerCase();

  return (
    start.packageName.toLowerCase().includes(needle) ||
    start.scriptName.toLowerCase().includes(needle)
  );
};

const detectTags = (start) => {
  const tags = new Set();
  const commandLower = start.command.toLowerCase();
  const dirLower = start.dir.toLowerCase();

  if (
    // The approval server example simulates a request locally and exits.
    (getStartName(start) !== 'agent-patterns:start:human-in-the-loop-server' &&
      SERVER_COMMAND_KEYWORDS.some((keyword) =>
        commandLower.includes(keyword),
      )) ||
    SERVER_PATH_KEYWORDS.some((keyword) => dirLower.includes(keyword))
  ) {
    tags.add('server');
  }

  if (
    AUDIO_PATH_KEYWORDS.some((keyword) => dirLower.includes(keyword)) ||
    AUDIO_PATH_KEYWORDS.some((keyword) => commandLower.includes(keyword))
  ) {
    tags.add('audio');
  }

  if (
    EXTERNAL_STARTS.has(getStartName(start)) ||
    EXTERNAL_COMMAND_KEYWORDS.some((keyword) => commandLower.includes(keyword))
  ) {
    tags.add('external');
  }

  if (isInteractiveStart(start)) {
    tags.add('interactive');
  }

  return tags;
};

const collectStartScripts = async (filter) => {
  const entries = await fs.readdir(examplesDir, { withFileTypes: true });
  const starts = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }

    const packageJsonPath = path.join(examplesDir, entry.name, 'package.json');

    let packageJsonRaw;

    try {
      packageJsonRaw = await fs.readFile(packageJsonPath, 'utf-8');
    } catch (error) {
      if (error?.code === 'ENOENT') {
        continue;
      }

      throw new Error(
        `Failed to read ${packageJsonPath}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    let packageJson;
    try {
      packageJson = JSON.parse(packageJsonRaw);
    } catch (error) {
      throw new Error(
        `Failed to parse ${packageJsonPath}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    const scripts = packageJson?.scripts ?? {};

    for (const [scriptName, command] of Object.entries(scripts)) {
      if (!START_PATTERN.test(scriptName)) {
        continue;
      }

      const start = {
        packageName:
          typeof packageJson?.name === 'string' ? packageJson.name : entry.name,
        scriptName,
        dir: path.dirname(packageJsonPath),
        command: String(command),
      };

      if (isExcludedStart(start)) {
        continue;
      }

      if (matchesFilter(start, filter)) {
        starts.push({ ...start, tags: detectTags(start) });
      }
    }
  }

  return starts.sort(
    (left, right) =>
      left.dir.localeCompare(right.dir) ||
      left.scriptName.localeCompare(right.scriptName),
  );
};

const validateLog = async ({ start, logFile, exitCode }) => {
  if (!logFile) {
    return { status: 'unknown', reason: 'missing-log-path' };
  }
  let logText = '';
  try {
    logText = await fs.readFile(logFile, 'utf-8');
  } catch (_error) {
    return { status: 'unknown', reason: 'log-read-failed' };
  }

  if (!logText.trim()) {
    return { status: 'unexpected', reason: 'log-empty' };
  }

  if (exitCode === 0) {
    return { status: 'ok' };
  }

  const expected = EXPECTED_FAILURE_PATTERNS.find((pattern) => {
    const name = `${start.packageName}:${start.scriptName}`;
    return (
      (pattern.name === name || name.endsWith(pattern.name)) &&
      pattern.match.test(logText)
    );
  });

  if (expected) {
    return { status: 'expected-failure', reason: expected.reason };
  }

  return { status: 'unexpected', reason: 'exit-nonzero-no-match' };
};

const shouldRetryTransientPnpmFailure = async ({ exitCode, logFile }) => {
  if (exitCode === 0 || !logFile) {
    return false;
  }

  let logText = '';
  try {
    logText = await fs.readFile(logFile, 'utf-8');
  } catch {
    return false;
  }

  // pnpm occasionally reads a partially-written workspace state file under parallel example starts.
  return TRANSIENT_PNPM_WORKSPACE_STATE_PATTERNS.every((pattern) =>
    pattern.test(logText),
  );
};

const shouldSkip = (tags, overrides) => {
  const blocked = new Set(['interactive', 'server', 'audio', 'external']);
  for (const override of overrides) {
    blocked.delete(override);
  }

  const reasons = new Set([...tags].filter((tag) => blocked.has(tag)));
  return { skip: reasons.size > 0, reasons };
};

const formatTags = (tags) =>
  tags.size ? `[tags: ${[...tags].sort().join(', ')}]` : '';

// Keep diagnostics limited to process metadata. Execa errors may include child output.
export function describeFailure(error) {
  const details = [];
  if (error?.timedOut) details.push('timed out');
  if (error?.signal) details.push(error.signal);
  if (typeof error?.exitCode === 'number')
    details.push(`exit ${error.exitCode}`);
  if (!details.length) details.push('exit unknown');
  if (typeof error?.durationMs === 'number')
    details.push(`${Math.round(error.durationMs)} ms`);
  return details.join(', ');
}

export function getExampleTimeoutMs(start, environment = process.env) {
  if (
    start.packageName === 'financial-research-agent' ||
    start.scriptName.includes('computer-use')
  ) {
    return 600_000;
  }

  const configured = Number(environment.EXAMPLES_EXECA_TIMEOUT_MS);
  if (configured) return configured;

  // Allow time for memory consolidation or multiple agents to finish their turns.
  const name = getStartName(start);
  return name === 'sandbox:start:memory-generation' ||
    name === 'sandbox:start:memory-multi-agent-multiturn'
    ? 600_000
    : 300_000;
}

const runStarts = async (
  starts,
  dryRun,
  overrides,
  interactiveMode,
  failFast,
  verbose,
  autoSkipSet,
) => {
  let passed = 0;
  let skipped = 0;
  let failed = 0;
  let unexpected = 0;
  let expectedFailures = 0;
  let validationUnknown = 0;
  const concurrency = Math.max(
    1,
    Number(process.env.EXAMPLES_CONCURRENCY) || 4,
  );
  const logsDir = path.join(rootDir, '.tmp', 'examples-start-logs');
  await fs.mkdir(logsDir, { recursive: true });
  const running = new Set();
  const results = [];
  let cancelled = false;
  const requestCancel = (reason) => {
    if (cancelled) {
      return;
    }
    cancelled = true;
    console.error(`\nCancellation requested: ${reason}. Stopping workers…`);
    for (const child of running) {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
  };

  const sigHandler = (signal) => {
    requestCancel(`received ${signal}`);
  };
  process.on('SIGINT', sigHandler);
  process.on('SIGTERM', sigHandler);

  let index = 0;
  const next = () => {
    if (cancelled) return null;
    if (index >= starts.length) return null;
    const start = starts[index];
    index += 1;
    return start;
  };

  let serializedStartTail = Promise.resolve();
  const acquireSerializedStart = async (start) => {
    const name = `${start.packageName}:${start.scriptName}`;
    if (!SERIALIZED_EXAMPLE_STARTS.has(name)) {
      return () => {};
    }

    const previous = serializedStartTail;
    let release = () => {};
    serializedStartTail = new Promise((resolve) => {
      release = resolve;
    });

    await previous;
    console.log(
      `   [serialized] ${name} runs one at a time to avoid shared sandbox memory generation conflicts.`,
    );
    return release;
  };

  const worker = async () => {
    while (true) {
      const start = next();
      if (!start) {
        return;
      }
      const { skip, reasons } = shouldSkip(start.tags, overrides);
      const tagLabel =
        verbose && start.tags.size ? ` ${formatTags(start.tags)}` : '';

      const conditionalAutoSkipReason =
        interactiveMode === 'auto' ? getConditionalAutoSkipReason(start) : null;
      const autoSkip =
        interactiveMode === 'auto' &&
        (autoSkipSet.has(`${start.packageName}:${start.scriptName}`) ||
          conditionalAutoSkipReason !== null);

      if (skip) {
        const reasonLabel = reasons.size
          ? ` (skipped: ${[...reasons].sort().join(', ')})`
          : '';
        const relativeDir = path.relative(rootDir, start.dir) || '.';
        console.log(
          `\n↷ Skipping ${start.packageName}:${start.scriptName}${tagLabel}${reasonLabel}. pnpm -C ${relativeDir} run ${start.scriptName}`,
        );
        skipped += 1;
        results.push({ start, status: 'skipped', reason: 'tag' });
        continue;
      }

      if (autoSkip) {
        const relativeDir = path.relative(rootDir, start.dir) || '.';
        const reasonLabel = conditionalAutoSkipReason
          ? ` (${conditionalAutoSkipReason})`
          : ' (auto-skip list)';
        console.log(
          `\n↷ Skipping ${start.packageName}:${start.scriptName}${tagLabel}${reasonLabel}. pnpm -C ${relativeDir} run ${start.scriptName}`,
        );
        skipped += 1;
        results.push({
          start,
          status: 'skipped',
          reason: conditionalAutoSkipReason ?? 'auto-skip',
        });
        continue;
      }

      const relativeDir = path.relative(rootDir, start.dir) || '.';
      console.log(
        `\n→ ${start.packageName}:${start.scriptName}${tagLabel}\n   pnpm -C ${relativeDir} run ${start.scriptName}\n   ${start.command}`,
      );

      if (dryRun) {
        results.push({ start, status: 'dry-run' });
        continue;
      }

      const releaseSerializedStart = await acquireSerializedStart(start);
      try {
        let logFile;
        let logStream;
        const flushLogStream = () =>
          new Promise((resolve) => {
            if (!logStream) {
              resolve();
              return;
            }
            if (logStream.closed) {
              resolve();
              return;
            }
            logStream.end(() => resolve());
          });
        try {
          const key = `${start.packageName}:${start.scriptName}`;
          const dirKey = `${path.basename(start.dir)}:${start.scriptName}`;
          const resolvedAutoInput =
            DEFAULT_INTERACTIVE_INPUTS.get(key) ??
            DEFAULT_INTERACTIVE_INPUTS.get(dirKey) ??
            process.env.EXAMPLES_INTERACTIVE_DEFAULT_INPUT;
          const autoInput =
            interactiveMode === 'auto' && resolvedAutoInput
              ? resolvedAutoInput
              : undefined;

          if (interactiveMode === 'auto') {
            const label =
              autoInput && start.tags.has('interactive')
                ? '[auto-input enabled]'
                : start.tags.has('interactive')
                  ? '[interactive: no auto-input configured]'
                  : autoInput
                    ? '[auto-input enabled]'
                    : '[auto-input not found for this script]';
            console.log(`   ${label}`);
          }

          const childEnv = { ...process.env };
          if (interactiveMode === 'auto' && start.tags.has('interactive')) {
            childEnv.AUTO_APPROVE_HITL ??= '1';
          }
          if (start.scriptName.includes('apply-patch')) {
            childEnv.APPLY_PATCH_AUTO_APPROVE =
              childEnv.APPLY_PATCH_AUTO_APPROVE ?? '1';
          }
          if (start.packageName === 'mcp') {
            childEnv.AUTO_APPROVE_MCP =
              childEnv.AUTO_APPROVE_MCP ?? childEnv.AUTO_APPROVE_HITL ?? '1';
          }

          logFile = path.join(
            logsDir,
            `${start.packageName.replace(/[^\w.-]/g, '_')}__${start.scriptName.replace(/[^\w.-]/g, '_')}.log`,
          );
          console.log(`   log: ${path.relative(rootDir, logFile)}`);

          let attempt = 1;
          while (true) {
            // Truncate per-script log on each attempt so only the latest execution remains.
            logStream = createWriteStream(logFile, { flags: 'w' });
            const child = execa(
              'pnpm',
              ['-C', start.dir, 'run', start.scriptName],
              {
                stdio: 'pipe',
                input: autoInput,
                env: childEnv,
                timeout: getExampleTimeoutMs(start),
              },
            );
            if (child.stdout) {
              child.stdout.pipe(logStream);
            }
            if (child.stderr) {
              child.stderr.pipe(logStream);
            }
            running.add(child);
            try {
              await child;
              await flushLogStream();
              passed += 1;
              const validation = await validateLog({
                start,
                logFile,
                exitCode: 0,
              });
              if (validation.status === 'unexpected') {
                unexpected += 1;
              } else if (validation.status === 'unknown') {
                validationUnknown += 1;
              }
              results.push({
                start,
                status: 'passed',
                logFile,
                usedAutoInput: Boolean(autoInput),
                validation,
              });
              break;
            } catch (error) {
              await flushLogStream();
              const exitCode =
                typeof error?.exitCode === 'number'
                  ? error.exitCode
                  : 'unknown';
              const shouldRetry =
                !error?.timedOut &&
                !error?.signal &&
                attempt < 2 &&
                (await shouldRetryTransientPnpmFailure({ exitCode, logFile }));
              if (shouldRetry) {
                console.warn(
                  `   !! ${start.packageName}:${start.scriptName} hit transient pnpm workspace state parsing; retrying once`,
                );
                attempt += 1;
                continue;
              }
              throw error;
            } finally {
              running.delete(child);
              if (logStream && !logStream.closed) {
                logStream.end();
              }
            }
          }
        } catch (error) {
          const exitCode =
            typeof error?.exitCode === 'number' ? error.exitCode : 'unknown';
          await flushLogStream();
          if (exitCode === 0 && !error?.timedOut && !error?.signal) {
            passed += 1;
            const validation = await validateLog({
              start,
              logFile,
              exitCode: 0,
            });
            if (validation.status === 'unexpected') {
              unexpected += 1;
            } else if (validation.status === 'unknown') {
              validationUnknown += 1;
            }
            results.push({
              start,
              status: 'passed',
              logFile,
              validation,
              usedAutoInput: Boolean(
                interactiveMode === 'auto' &&
                (start.tags.has('interactive') ||
                  DEFAULT_INTERACTIVE_INPUTS.has(
                    `${start.packageName}:${start.scriptName}`,
                  )),
              ),
            });
            continue;
          }
          failed += 1;
          const failure = describeFailure(error);
          console.error(
            `   !! ${start.packageName}:${start.scriptName} failed (${failure})`,
          );

          const validation =
            error?.timedOut || error?.signal
              ? { status: 'unexpected' }
              : await validateLog({ start, logFile, exitCode });
          if (validation.status === 'expected-failure') {
            expectedFailures += 1;
          } else if (validation.status === 'unexpected') {
            unexpected += 1;
          } else if (validation.status === 'unknown') {
            validationUnknown += 1;
          }
          results.push({
            start,
            status: 'failed',
            failure,
            logFile,
            validation,
            usedAutoInput: Boolean(
              interactiveMode === 'auto' &&
              (start.tags.has('interactive') ||
                DEFAULT_INTERACTIVE_INPUTS.has(
                  `${start.packageName}:${start.scriptName}`,
                )),
            ),
          });
          if (failFast) {
            requestCancel('fail-fast');
            return;
          }
        }
      } finally {
        releaseSerializedStart();
      }
      if (cancelled) {
        return;
      }
    }
  };

  const workers = Array.from({ length: concurrency }, () => worker());
  await Promise.all(workers);

  console.log(
    `\nDone. Attempted ${passed + failed} start script(s), passed ${passed}, failed ${failed}, skipped ${skipped}.`,
  );

  const failedList = results.filter((r) => r.status === 'failed');
  if (failedList.length) {
    console.log('Failures:');
    for (const item of failedList) {
      const validationLabel =
        item.validation?.status === 'expected-failure'
          ? ` (expected: ${item.validation.reason})`
          : item.validation?.status === 'unexpected'
            ? ' (unexpected)'
            : item.validation?.status === 'unknown'
              ? ' (validation unavailable)'
              : '';
      console.log(
        ` - ${item.start.packageName}:${item.start.scriptName} (${item.failure})${validationLabel}`,
      );
    }
  }

  console.log(
    `Validation summary: unexpected=${unexpected}, expected_failures=${expectedFailures}, unknown=${validationUnknown}.`,
  );

  const formatCell = (text, width) =>
    (text ?? '').length > width
      ? `${text.slice(0, width - 1)}…`
      : (text ?? '').padEnd(width, ' ');

  const rows = results.map((r) => {
    const name = `${r.start.packageName}:${r.start.scriptName}`;
    const status = r.status;
    let info = '';
    if (status === 'failed') {
      info = r.validation?.reason
        ? `${r.failure} (${r.validation.reason})`
        : r.failure;
    } else if (status === 'skipped') {
      info = r.reason ?? 'skipped';
    } else if (r.validation?.status === 'unexpected') {
      info = `unexpected: ${r.validation.reason ?? ''}`;
    } else if (status === 'passed') {
      info = r.usedAutoInput ? 'exit 0 (auto-input)' : 'exit 0';
    } else {
      info = 'ok';
    }
    const logPath = r.logFile ? path.relative(rootDir, r.logFile) : '-';
    return {
      status,
      name,
      info,
      logPath,
    };
  });

  const statusW = 10;
  const nameW = 42;
  const infoW = 50;
  console.log('\nAll start results:');
  console.log(
    `${formatCell('status', statusW)} ${formatCell('package:script', nameW)} ${formatCell('info', infoW)} log`,
  );
  console.log(
    `${'-'.repeat(statusW)} ${'-'.repeat(nameW)} ${'-'.repeat(infoW)} ---`,
  );
  for (const row of rows) {
    console.log(
      `${formatCell(row.status, statusW)} ${formatCell(row.name, nameW)} ${formatCell(row.info, infoW)} ${row.logPath}`,
    );
  }

  return failed === 0 ? 0 : 1;
};

const main = async () => {
  const {
    dryRun,
    filter,
    includeServer,
    includeInteractive,
    includeAudio,
    includeExternal,
    interactiveMode,
    failFast,
    verbose,
    printAutoSkip,
  } = parseArgs(process.argv.slice(2));

  const starts = await collectStartScripts(filter);
  const autoSkipSet = loadAutoSkip();

  if (printAutoSkip) {
    console.log('Auto-skip list (source: EXAMPLES_AUTO_SKIP or defaults):');
    for (const item of Array.from(autoSkipSet).sort()) {
      console.log(` - ${item}`);
    }
    return 0;
  }

  if (starts.length === 0) {
    console.log('No start scripts found under examples.');
    return 0;
  }

  console.log(`Interactive mode: ${interactiveMode}`);

  console.log(
    `Found ${starts.length} start scripts under examples${
      filter ? ` (filtered by "${filter}")` : ''
    }.`,
  );

  const overrides = new Set();
  if (includeServer) {
    overrides.add('server');
  }
  if (includeInteractive) {
    overrides.add('interactive');
  }
  if (includeAudio) {
    overrides.add('audio');
  }
  if (includeExternal) {
    overrides.add('external');
  }

  return runStarts(
    starts,
    dryRun,
    overrides,
    interactiveMode,
    failFast,
    verbose,
    autoSkipSet,
  );
};

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main()
    .then((exitCode) => {
      process.exitCode = exitCode ?? 0;
    })
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
