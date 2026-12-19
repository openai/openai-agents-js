/**
 * This is just a super simple in-memory database for the demo.
 * In a real application, you would use a proper database that persists the data.
 */

export class Database<Value> {
  #database: Map<string, Value>;

  constructor() {
    this.#database = new Map();
  }

  // Consume the exact snapshot we validated, before executing any approved tools.
  consume(key: string, expected: Value) {
    return this.#database.get(key) === expected && this.#database.delete(key);
  }

  get(key: string) {
    return this.#database.get(key);
  }

  async set(key: string, value: Value) {
    this.#database.set(key, value);
  }
}

let database: Database<string> | undefined;

export function db() {
  if (!database) {
    database = new Database<string>();
  }
  return database;
}
