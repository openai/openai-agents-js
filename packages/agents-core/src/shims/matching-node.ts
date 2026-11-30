import process from 'node:process';
import nodeModule from 'node:module';

type Runtime = {
  isProxy: (value: unknown) => boolean;
  isBoxedPrimitive: (value: unknown) => boolean;
  lookupGetter: (this: object, key: string | number) => unknown;
  isMap: (value: unknown) => boolean;
  isSet: (value: unknown) => boolean;
  isNativeError: (value: unknown) => boolean;
};

const object = Object.prototype;
const array = Array.prototype;
const functions = Function.prototype;
const realm = globalThis;
let descriptor: typeof Reflect.getOwnPropertyDescriptor;
let parent: typeof Reflect.getPrototypeOf;
let apply: typeof Reflect.apply;
let format: (() => string) | undefined;
let bufferBinding: PropertyDescriptor | undefined;

function value(owner: object, key: PropertyKey) {
  return descriptor(owner, key)?.value;
}

function source(fn: unknown): string {
  return typeof fn === 'function' && typeof format === 'function'
    ? apply(format, fn, [])
    : '';
}

function native(fn: unknown, name: string): boolean {
  return (
    typeof fn === 'function' &&
    source(fn) === `function ${name}() { [native code] }` &&
    parent(fn) === functions &&
    value(fn, 'name') === name
  );
}

function methods(owner: object, names: string[]): boolean {
  for (let i = 0; i < names.length; i++) {
    if (!native(value(owner, names[i]), names[i])) return false;
  }
  return true;
}

const predicateNames = [
  'isProxy',
  'isBoxedPrimitive',
  'isMap',
  'isSet',
  'isNativeError',
] as const;

type Predicates = Omit<Runtime, 'lookupGetter'>;

function initialBinaryBindings() {
  let certify: (types: object) => Predicates | undefined;
  if ('value' in object || 'get' in object) return;
  // Standard data-valued Node module/VM exports bootstrap this one-time check.
  // No host formatter or reflection function is called before independent validation.
  try {
    const makeRequire = nodeModule.createRequire;
    if (typeof makeRequire !== 'function') return;
    const vm = makeRequire('/')('node:vm');
    const create = vm.createContext;
    const plain = vm.constants?.DONT_CONTEXTIFY;
    if (typeof create !== 'function' || typeof plain !== 'symbol') return;
    const clean = create(plain);
    const get = clean.Reflect.getOwnPropertyDescriptor;
    const inspect = (fn: unknown) =>
      typeof fn === 'function'
        ? clean.Reflect.apply(clean.Function.prototype.toString, fn, [])
        : '';
    const read = (owner: object, key: PropertyKey) => get(owner, key)?.value;
    const reflect = read(realm, 'Reflect');
    const candidate = read(functions, 'toString');
    const getOwn = read(reflect, 'getOwnPropertyDescriptor');
    const getParent = read(reflect, 'getPrototypeOf');
    const invoke = read(reflect, 'apply');
    if (
      inspect(candidate) !== 'function toString() { [native code] }' ||
      inspect(invoke) !== 'function apply() { [native code] }' ||
      inspect(getParent) !== 'function getPrototypeOf() { [native code] }' ||
      inspect(getOwn) !==
        'function getOwnPropertyDescriptor() { [native code] }'
    )
      return;
    // V8 distinguishes ordinary native functions from Proxy and bound callables.
    // Keep stack formatting entirely in this temporary realm and fail closed.
    clean.Error.stackTraceLimit = 1;
    clean.Error.prepareStackTrace = (_error: unknown, frames: unknown[]) =>
      frames.length;
    const ordinary = (fn: unknown) => {
      const record = new clean.Object();
      clean.Error.captureStackTrace(record, fn);
      return record.stack === 0;
    };
    const fn = clean.Array.isArray;
    if (
      !ordinary(fn) ||
      ordinary(new clean.Proxy(fn, new clean.Object())) ||
      ordinary(clean.Reflect.apply(clean.Function.prototype.bind, fn, [null]))
    )
      return;
    certify = (types) => {
      const predicates: { [K in keyof Predicates]: Predicates[K] | undefined } =
        {
          isProxy: undefined,
          isBoxedPrimitive: undefined,
          isMap: undefined,
          isSet: undefined,
          isNativeError: undefined,
        };
      for (let i = 0; i < predicateNames.length; i++) {
        const name = predicateNames[i];
        const predicate = value(types, name);
        if (
          inspect(predicate) !== 'function () { [native code] }' ||
          !ordinary(predicate) ||
          parent(predicate) !== functions ||
          value(predicate, 'name') !== '' ||
          value(predicate, 'length') !== 0 ||
          descriptor(predicate, Symbol.toStringTag)
        )
          return;
        predicates[name] = predicate;
      }
      // Anonymous native functions can occupy the wrong util.types slot.
      // Only invoke candidates after every non-invocation check has passed,
      // and keep their first inputs outside the application's object graph.
      const samples = [
        new clean.Proxy(new clean.Object(), new clean.Object()),
        new clean.Boolean(false),
        new clean.Map(),
        new clean.Set(),
        new clean.Error(),
      ];
      for (let i = 0; i < predicateNames.length; i++) {
        const predicate = predicates[predicateNames[i]]!;
        if (predicate(new clean.Object()) !== false) return;
        for (let j = 0; j < samples.length; j++) {
          if (predicate(samples[j]) !== (i === j)) return;
        }
      }
      return predicates as Predicates;
    };
    // Retain only verified host intrinsics, never a rejected wrapper or clean realm.
    format = candidate;
    apply = invoke;
    parent = getParent;
    descriptor = getOwn;
    bufferBinding = descriptor(realm, 'Buffer');
  } catch {
    return;
  }
  const load = value(process, 'getBuiltinModule');
  if (
    !source(load).endsWith(
      '  return normalizedId ? require(normalizedId) : undefined;\n}',
    ) ||
    parent(load) !== functions
  )
    return;
  const cloneFunction = value(realm, 'structuredClone');
  const clone = source(cloneFunction);
  if (
    !clone.startsWith('function structuredClone(value, options) {') ||
    !clone.endsWith(
      '  const serializedData = nativeStructuredClone(value, idlOptions);\n  return serializedData;\n}',
    ) ||
    parent(cloneFunction) !== functions
  )
    return;
  const buffer = value(load('node:buffer'), 'Buffer');
  if (
    !source(buffer).startsWith('function Buffer(') ||
    parent(buffer) !== value(realm, 'Uint8Array')
  )
    return;
  const isBuffer = value(buffer, 'isBuffer');
  if (
    source(isBuffer) !==
      'function isBuffer(b) {\n  return b instanceof Buffer;\n}' ||
    parent(isBuffer) !== functions
  )
    return;
  // The direct builtin owns a stable object even if util.types is replaced.
  try {
    const types = load('node:util/types');
    const predicates = types && certify(types);
    if (!predicates) return;
    return { load, cloneFunction, buffer, isBuffer, types, predicates };
  } catch {
    return;
  }
}

const binaryBindings = initialBinaryBindings();

function classifiers(util: typeof import('node:util')): Runtime | undefined {
  const types = value(util, 'types');
  if (!binaryBindings || types !== binaryBindings.types) return;
  const predicates = binaryBindings.predicates;
  for (let i = 0; i < predicateNames.length; i++) {
    const predicate = predicates[predicateNames[i]];
    if (
      value(types, predicateNames[i]) !== predicate ||
      parent(predicate) !== functions ||
      value(predicate, 'name') !== '' ||
      value(predicate, 'length') !== 0 ||
      descriptor(predicate, Symbol.toStringTag)
    )
      return;
  }
  const lookupGetter = value(object, '__lookupGetter__');
  if (
    !native(lookupGetter, '__lookupGetter__') ||
    descriptor(lookupGetter, 'call')
  )
    return;
  return { lookupGetter, ...predicates };
}

// The binary-aware serializer reads the global binding on each visit.
// Only Node's ordinary lazy getter or a data property can be skipped.
function ordinaryBinaryChecks(
  runtime: Runtime,
  module: typeof import('node:buffer'),
) {
  const field = descriptor(realm, 'Buffer');
  if (!field || '_Buffer' in realm) return false;
  if (
    !('value' in field) &&
    (!bufferBinding ||
      field.get !== value(bufferBinding, 'get') ||
      field.set !== value(bufferBinding, 'set') ||
      source(field.get) !== 'get() {\n      return _Buffer;\n    }' ||
      source(field.set) !== 'set(value) {\n      _Buffer = value;\n    }')
  )
    return false;
  const buffer = 'value' in field ? field.value : apply(field.get!, realm, []);
  if (
    buffer !== binaryBindings?.buffer ||
    typeof buffer !== 'function' ||
    runtime.isProxy(buffer) ||
    value(module, 'Buffer') !== buffer ||
    parent(buffer) !== Uint8Array ||
    value(buffer, 'isBuffer') !== binaryBindings?.isBuffer
  )
    return false;
  const prototype = value(buffer, 'prototype');
  if (
    !prototype ||
    typeof prototype !== 'object' ||
    runtime.isProxy(prototype) ||
    parent(prototype) !== Uint8Array.prototype ||
    value(prototype, 'constructor') !== buffer
  )
    return false;
  // instanceof can consult an inherited Symbol.hasInstance on either constructor.
  for (const ctor of [ArrayBuffer, buffer]) {
    let owner: object | null = ctor;
    while (owner !== functions) {
      if (
        !owner ||
        runtime.isProxy(owner) ||
        descriptor(owner, Symbol.hasInstance)
      )
        return false;
      owner = parent(owner);
    }
  }
  return native(value(functions, Symbol.hasInstance), '[Symbol.hasInstance]');
}

function ordinaryIterator(iterator: object, runtime: Runtime) {
  const owner = parent(iterator);
  if (
    !owner ||
    runtime.isProxy(owner) ||
    !native(value(owner, 'next'), 'next') ||
    descriptor(owner, Symbol.iterator)
  )
    return false;
  const shared = parent(owner);
  return (
    !!shared &&
    !runtime.isProxy(shared) &&
    parent(shared) === object &&
    native(value(shared, Symbol.iterator), '[Symbol.iterator]') &&
    !('return' in owner)
  );
}

// Fall back when an application can observe skipped reads, collection
// writes, or the publication of array elements through a custom species.
function ordinaryTraversal(runtime: Runtime) {
  const globals = [
    'Array',
    'ArrayBuffer',
    'Boolean',
    'Function',
    'JSON',
    'Map',
    'Math',
    'Object',
    'Reflect',
    'Set',
    'Symbol',
    'Uint8Array',
    'WeakMap',
    'WeakRef',
    'WeakSet',
  ];
  for (let i = 0; i < globals.length; i++) {
    const target = value(realm, globals[i]);
    if (
      !target ||
      runtime.isProxy(target) ||
      (typeof target === 'object' &&
        (parent(target) !== object || 'Infinity' in target)) ||
      (typeof target !== 'object' && typeof target !== 'function')
    )
      return false;
  }
  if (
    value(realm, 'globalThis') !== realm ||
    value(functions, 'toString') !== format ||
    !methods(functions, ['call', 'bind']) ||
    !methods(Reflect, [
      'apply',
      'ownKeys',
      'getPrototypeOf',
      'getOwnPropertyDescriptor',
    ]) ||
    !methods(Math, ['min']) ||
    !native(Array, 'Array') ||
    !native(Object, 'Object') ||
    !native(Symbol, 'Symbol') ||
    Object.prototype !== object ||
    Array.prototype !== array ||
    parent(array) !== object ||
    parent(object) !== null ||
    value(array, 'constructor') !== Array ||
    !native(descriptor(Array, Symbol.species)?.get, 'get [Symbol.species]') ||
    !native(Map, 'Map') ||
    !native(Set, 'Set') ||
    !native(WeakMap, 'WeakMap') ||
    !native(WeakRef, 'WeakRef') ||
    !methods(WeakRef.prototype, ['deref']) ||
    !native(WeakSet, 'WeakSet') ||
    !methods(WeakSet.prototype, ['add', 'has']) ||
    !native(Boolean, 'Boolean') ||
    !native(ArrayBuffer, 'ArrayBuffer') ||
    !methods(Object, [
      'keys',
      'entries',
      'getPrototypeOf',
      'getOwnPropertyDescriptor',
      'getOwnPropertySymbols',
    ]) ||
    !methods(object, ['hasOwnProperty']) ||
    descriptor(object.hasOwnProperty, 'call') ||
    !methods(Array, ['isArray', 'from']) ||
    !methods(array, [
      'entries',
      'values',
      'map',
      'filter',
      'flatMap',
      'every',
      'some',
      'includes',
      'slice',
      'push',
      'shift',
    ]) ||
    !methods(Map.prototype, ['entries', 'get', 'has', 'set', 'values']) ||
    !methods(Set.prototype, ['add', 'has', 'values']) ||
    !methods(WeakMap.prototype, ['get', 'set']) ||
    !methods(JSON, ['stringify']) ||
    !methods(ArrayBuffer, ['isView']) ||
    value(array, Symbol.iterator) !== array.values ||
    value(Map.prototype, Symbol.iterator) !== Map.prototype.entries ||
    value(Set.prototype, Symbol.iterator) !== Set.prototype.values
  )
    return false;
  if (
    !ordinaryIterator([].values(), runtime) ||
    !ordinaryIterator(new Map().entries(), runtime) ||
    !ordinaryIterator(new Set().values(), runtime)
  )
    return false;
  for (const owner of [array, object]) {
    for (const key of Reflect.ownKeys(owner)) {
      if (owner === object && typeof key === 'symbol') return false;
      if (typeof key === 'string' && key[0] >= '0' && key[0] <= '9')
        return false;
    }
  }
  // Some foreign allocators have been given a local Function prototype.
  if (
    parent(apply(Array.from, undefined, [{ __proto__: null, length: 0 }])) !==
    array
  )
    return false;
  for (const name of ['map', 'flatMap', 'filter', 'slice']) {
    if (
      parent(apply(value(array, name), { length: 0 }, [() => false])) !== array
    )
      return false;
  }
  return ![
    'then',
    'type',
    'toJSON',
    'role',
    'content',
    'status',
    'phase',
    'text',
    'annotations',
    'logprobs',
    'id',
    'mediaType',
    'providerData',
    'validateReplacements',
  ].some((key) => key in array);
}

// These Node wrappers are written in JavaScript. Unknown implementations,
// including changes in Node itself, take the regular matching and copy paths.
export function matchingRuntime(): Runtime | undefined {
  if (!binaryBindings) return;
  if ('value' in object || 'get' in object) return;
  const load = value(process, 'getBuiltinModule');
  if (
    load !== binaryBindings.load ||
    value(realm, 'structuredClone') !== binaryBindings.cloneFunction
  )
    return;
  // Loading the CommonJS value on demand avoids reading unrelated ESM exports.
  const runtime = classifiers(load('node:util'));
  if (
    !runtime ||
    !ordinaryTraversal(runtime) ||
    !ordinaryBinaryChecks(runtime, load('node:buffer'))
  )
    return;
  return runtime;
}
