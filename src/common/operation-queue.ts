export class OperationQueue {

  private readonly operations = new Map<string, Promise<unknown>>();

  private exclusive?: Promise<unknown>;

  // A shared directory can span every key. Drain existing operations and queue new ones behind it.
  async runExclusive(action: () => Promise<void>): Promise<void> {

    const operation = Promise.allSettled([this.exclusive, ...this.operations.values()]).then(
      action,
    );

    this.operations.clear();

    this.exclusive = operation;

    try {

      await operation;

    } finally {

      if (this.exclusive === operation) {
        this.exclusive = undefined;
      }
    }
  }

  async run<T>(key: string, action: () => Promise<T>): Promise<T> {

    // Queue the next writer even if the previous operation failed.
    const operation = Promise.resolve(this.operations.get(key) ?? this.exclusive).then(
      action,
      action,
    );

    this.operations.set(key, operation);

    try {

      return await operation;

    } finally {

      if (this.operations.get(key) === operation) {
        this.operations.delete(key);
      }
    }
  }
}
