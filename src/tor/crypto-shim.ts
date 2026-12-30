export default { randomBytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)) };
