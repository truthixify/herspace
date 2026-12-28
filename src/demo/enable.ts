// Only unbundled loopback tools need the development flag. The release compiler folds it away.
Object.defineProperty(globalThis, '__HERSPACE_DEV__', { value: true, configurable: false });
