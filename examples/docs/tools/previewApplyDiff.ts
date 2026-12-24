import { applyDiff } from '@openai/agents';

const original = `function connectTimeout() {
  return 5;
}

function readTimeout() {
  return 5;
}`;

const diff = `@@
 function readTimeout() {
-  return 5;
+  return 10;
 }`;

const preview = applyDiff(original, diff);
console.log(`Before:\n${original}`);
console.log(`After:\n${preview}`);
